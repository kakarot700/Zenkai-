package app.otaku.anime.download;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.media.MediaMuxer;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * Disk-first native remuxer and MediaStore writer.
 *
 * - For progressive MP4: streams the assembled on-disk file directly into
 *   MediaStore.Downloads (API 29+) or public Downloads (API 24-28) using
 *   256 KB buffered I/O (zero full-file RAM buffering).
 * - For HLS segments (MPEG-TS or fMP4): concatenates segments sequentially
 *   on disk into a temp container, remuxes into a clean seekable MP4 using
 *   Android's MediaExtractor + MediaMuxer (API 24+ safe path constructor),
 *   and commits atomically (`IS_PENDING=1` -> `0`) to Downloads.
 */
public final class NativeMp4Remuxer {

    private static final int IO_BUFFER_BYTES = 256 * 1024;
    private static final int MAX_SAMPLE_BUFFER_BYTES = 2 * 1024 * 1024;

    public static final class CommitResult {
        public final String filename;
        public final String uri;
        public final long bytes;

        public CommitResult(String filename, String uri, long bytes) {
            this.filename = filename;
            this.uri = uri;
            this.bytes = bytes;
        }
    }

    private NativeMp4Remuxer() {}

    /**
     * Concatenates on-disk HLS segments and remuxes into a seekable MP4 on disk,
     * then writes the final MP4 atomically into Android Downloads.
     */
    public static CommitResult remuxSegmentsAndCommit(
        Context context,
        File workDir,
        File initSegment,
        List<File> segmentFiles,
        String filename,
        String mimeType
    ) throws IOException {
        File combinedInput = new File(workDir, "combined_input.bin");
        File remuxedOutput = new File(workDir, "remuxed_output.mp4");

        try {
            concatenateFiles(initSegment, segmentFiles, combinedInput);
            File finalMediaFile;
            if (tryMediaMuxerRemux(combinedInput, remuxedOutput) && remuxedOutput.length() > 0) {
                finalMediaFile = remuxedOutput;
            } else {
                // If source is already a playable MP4/fMP4 stream that MediaExtractor
                // couldn't re-containerize, commit the assembled stream directly.
                finalMediaFile = combinedInput;
            }
            return commitFileToDownloads(context, finalMediaFile, filename, mimeType);
        } finally {
            safeDelete(combinedInput);
            safeDelete(remuxedOutput);
        }
    }

    /**
     * Streams a finished on-disk file directly into Android's public Downloads
     * folder with atomic MediaStore IS_PENDING commit on API 29+ or legacy
     * public Downloads + MediaScannerConnection on API 24-28.
     */
    public static CommitResult commitFileToDownloads(
        Context context,
        File sourceFile,
        String requestedFilename,
        String requestedMimeType
    ) throws IOException {
        if (context == null) throw new IOException("Android context unavailable.");
        if (sourceFile == null || !sourceFile.exists() || sourceFile.length() == 0) {
            throw new IOException("Assembled media file is empty.");
        }

        String safeName = DownloadUrlValidator.sanitizeFilename(requestedFilename, "zenkai-episode.mp4");
        String safeMime = DownloadUrlValidator.sanitizeMimeType(requestedMimeType);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ContentResolver resolver = context.getContentResolver();
            ContentValues values = new ContentValues();
            values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
            values.put(MediaStore.Downloads.MIME_TYPE, safeMime);
            values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
            values.put(MediaStore.Downloads.IS_PENDING, 1);

            Uri itemUri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (itemUri == null) {
                throw new IOException("Could not create entry in Android Downloads.");
            }
            try {
                long written;
                try (
                    InputStream in = new BufferedInputStream(new FileInputStream(sourceFile), IO_BUFFER_BYTES);
                    OutputStream rawOut = resolver.openOutputStream(itemUri, "w")
                ) {
                    if (rawOut == null) {
                        throw new IOException("Could not open Downloads output stream.");
                    }
                    try (OutputStream out = new BufferedOutputStream(rawOut, IO_BUFFER_BYTES)) {
                        written = copyStream(in, out);
                    }
                }
                ContentValues done = new ContentValues();
                done.put(MediaStore.Downloads.IS_PENDING, 0);
                resolver.update(itemUri, done, null, null);
                return new CommitResult(safeName, itemUri.toString(), written);
            } catch (Exception e) {
                try {
                    resolver.delete(itemUri, null, null);
                } catch (Exception ignored) {
                    /* ignore cleanup error */
                }
                if (e instanceof IOException) throw (IOException) e;
                throw new IOException("Failed writing file to MediaStore: " + e.getMessage(), e);
            }
        } else {
            File downloadsDir = Environment.getExternalStoragePublicDirectory(
                Environment.DIRECTORY_DOWNLOADS
            );
            if (!downloadsDir.exists() && !downloadsDir.mkdirs()) {
                throw new IOException("Could not access Downloads directory.");
            }
            File target = resolveUniqueLegacyFile(downloadsDir, safeName);
            String canonicalDir = downloadsDir.getCanonicalPath() + File.separator;
            if (!target.getCanonicalPath().startsWith(canonicalDir)) {
                throw new IOException("Refused file path outside Downloads directory.");
            }
            long written;
            try (
                InputStream in = new BufferedInputStream(new FileInputStream(sourceFile), IO_BUFFER_BYTES);
                OutputStream out = new BufferedOutputStream(new FileOutputStream(target), IO_BUFFER_BYTES)
            ) {
                written = copyStream(in, out);
            } catch (IOException e) {
                safeDelete(target);
                throw e;
            }
            MediaScannerConnection.scanFile(
                context,
                new String[] { target.getAbsolutePath() },
                new String[] { safeMime },
                null
            );
            return new CommitResult(target.getName(), Uri.fromFile(target).toString(), written);
        }
    }

    /**
     * Saves small auxiliary text/binary bytes (e.g., `.vtt` subtitles) directly
     * into Android Downloads.
     */
    public static CommitResult commitBytesToDownloads(
        Context context,
        File workDir,
        byte[] data,
        String filename,
        String mimeType
    ) throws IOException {
        File tmp = new File(workDir, "aux_" + System.currentTimeMillis() + ".tmp");
        try {
            try (FileOutputStream fos = new FileOutputStream(tmp)) {
                fos.write(data);
            }
            return commitFileToDownloads(context, tmp, filename, mimeType);
        } finally {
            safeDelete(tmp);
        }
    }

    private static void concatenateFiles(File initSegment, List<File> segments, File dest) throws IOException {
        byte[] buffer = new byte[IO_BUFFER_BYTES];
        try (OutputStream out = new BufferedOutputStream(new FileOutputStream(dest), IO_BUFFER_BYTES)) {
            if (initSegment != null && initSegment.exists() && initSegment.length() > 0) {
                appendFile(initSegment, out, buffer);
            }
            for (File seg : segments) {
                if (seg != null && seg.exists() && seg.length() > 0) {
                    appendFile(seg, out, buffer);
                }
            }
        }
    }

    private static void appendFile(File src, OutputStream out, byte[] buffer) throws IOException {
        try (InputStream in = new BufferedInputStream(new FileInputStream(src), IO_BUFFER_BYTES)) {
            int n;
            while ((n = in.read(buffer)) > 0) {
                out.write(buffer, 0, n);
            }
        }
    }

    private static boolean tryMediaMuxerRemux(File input, File output) {
        MediaExtractor extractor = new MediaExtractor();
        MediaMuxer muxer = null;
        boolean muxerStarted = false;
        try {
            extractor.setDataSource(input.getAbsolutePath());
            int trackCount = extractor.getTrackCount();
            if (trackCount <= 0) {
                return false;
            }

            muxer = new MediaMuxer(output.getAbsolutePath(), MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4);
            Map<Integer, Integer> trackMap = new HashMap<>();
            int maxBufferSize = 256 * 1024;

            for (int i = 0; i < trackCount; i++) {
                MediaFormat format = extractor.getTrackFormat(i);
                String mime = format.getString(MediaFormat.KEY_MIME);
                if (mime == null) continue;
                if (mime.startsWith("video/") || mime.startsWith("audio/")) {
                    try {
                        int muxTrack = muxer.addTrack(format);
                        trackMap.put(i, muxTrack);
                        extractor.selectTrack(i);
                        if (format.containsKey(MediaFormat.KEY_MAX_INPUT_SIZE)) {
                            int trackMax = format.getInteger(MediaFormat.KEY_MAX_INPUT_SIZE);
                            if (trackMax > maxBufferSize) {
                                maxBufferSize = Math.min(trackMax, MAX_SAMPLE_BUFFER_BYTES);
                            }
                        }
                    } catch (Exception ignored) {
                        /* Skip unsupported track formats (e.g. timed metadata/ID3) */
                    }
                }
            }

            if (trackMap.isEmpty()) {
                return false;
            }

            muxer.start();
            muxerStarted = true;

            ByteBuffer sampleBuffer = ByteBuffer.allocate(Math.max(256 * 1024, maxBufferSize));
            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            Map<Integer, Long> lastPtsByTrack = new HashMap<>();

            while (true) {
                int trackIndex = extractor.getSampleTrackIndex();
                if (trackIndex < 0) break;

                Integer muxTrack = trackMap.get(trackIndex);
                if (muxTrack == null) {
                    extractor.advance();
                    continue;
                }

                sampleBuffer.clear();
                int sampleSize = extractor.readSampleData(sampleBuffer, 0);
                if (sampleSize < 0) {
                    break;
                }

                long pts = extractor.getSampleTime();
                if (pts < 0) pts = 0;
                Long prevPts = lastPtsByTrack.get(muxTrack);
                if (prevPts != null && pts < prevPts) {
                    pts = prevPts + 1;
                }
                lastPtsByTrack.put(muxTrack, pts);

                info.offset = 0;
                info.size = sampleSize;
                info.presentationTimeUs = pts;
                int sampleFlags = extractor.getSampleFlags();
                info.flags = 0;
                if ((sampleFlags & MediaExtractor.SAMPLE_FLAG_SYNC) != 0) {
                    info.flags |= MediaCodec.BUFFER_FLAG_KEY_FRAME;
                }

                muxer.writeSampleData(muxTrack, sampleBuffer, info);
                extractor.advance();
            }

            return true;
        } catch (Exception e) {
            safeDelete(output);
            return false;
        } finally {
            try {
                extractor.release();
            } catch (Exception ignored) {
                /* ignore */
            }
            if (muxer != null) {
                if (muxerStarted) {
                    try {
                        muxer.stop();
                    } catch (Exception ignored) {
                        /* ignore */
                    }
                }
                try {
                    muxer.release();
                } catch (Exception ignored) {
                    /* ignore */
                }
            }
        }
    }

    private static long copyStream(InputStream in, OutputStream out) throws IOException {
        byte[] buf = new byte[IO_BUFFER_BYTES];
        long total = 0L;
        int n;
        while ((n = in.read(buf)) > 0) {
            out.write(buf, 0, n);
            total += n;
        }
        out.flush();
        return total;
    }

    private static File resolveUniqueLegacyFile(File dir, String filename) {
        File candidate = new File(dir, filename);
        if (!candidate.exists()) return candidate;
        int dot = filename.lastIndexOf('.');
        String stem = dot > 0 ? filename.substring(0, dot) : filename;
        String ext = dot > 0 ? filename.substring(dot) : "";
        for (int i = 1; i <= 999; i++) {
            File next = new File(dir, stem + " (" + i + ")" + ext);
            if (!next.exists()) return next;
        }
        return new File(dir, stem + "-" + System.currentTimeMillis() + ext);
    }

    private static void safeDelete(File file) {
        if (file != null && file.exists()) {
            //noinspection ResultOfMethodCallIgnored
            file.delete();
        }
    }
}
