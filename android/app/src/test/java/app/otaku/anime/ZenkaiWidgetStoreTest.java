package app.otaku.anime;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.util.Arrays;
import java.util.List;

public class ZenkaiWidgetStoreTest {

    @Test
    public void sanitizeRoute_allowsSafeInternalPathsAndBlocksUnsafeSchemes() {
        assertEquals("/watch/al-1/2?ep=2", ZenkaiWidgetStore.sanitizeRoute("/watch/al-1/2?ep=2"));
        assertEquals("/search", ZenkaiWidgetStore.sanitizeRoute("  /search  "));
        assertEquals("/", ZenkaiWidgetStore.sanitizeRoute("javascript:alert(1)"));
        assertEquals("/", ZenkaiWidgetStore.sanitizeRoute("https://evil.example/phish"));
        assertEquals("/", ZenkaiWidgetStore.sanitizeRoute("//evil.example/redirect"));
        assertEquals("/", ZenkaiWidgetStore.sanitizeRoute(null));
        assertEquals("/", ZenkaiWidgetStore.sanitizeRoute(""));
    }

    @Test
    public void serializeAndDeserialize_roundTripsWidgetEntries() {
        List<ZenkaiWidgetStore.WidgetEntry> entries = Arrays.asList(
                new ZenkaiWidgetStore.WidgetEntry("Frieren", "Ep 4 · SUB", "/watch/al-1/4?ep=4"),
                new ZenkaiWidgetStore.WidgetEntry("Dandadan", "Airs in 2h", "/anime/al-2")
        );

        String json = ZenkaiWidgetStore.serializeEntries(entries);
        List<ZenkaiWidgetStore.WidgetEntry> parsed = ZenkaiWidgetStore.parseEntries(json);

        assertEquals(2, parsed.size());
        assertEquals("Frieren", parsed.get(0).title);
        assertEquals("Ep 4 · SUB", parsed.get(0).subtitle);
        assertEquals("/watch/al-1/4?ep=4", parsed.get(0).route);
        assertEquals("Dandadan", parsed.get(1).title);
        assertEquals("/anime/al-2", parsed.get(1).route);
    }

    @Test
    public void parseEntries_handlesMalformedOrEmptyJsonGracefully() {
        assertTrue(ZenkaiWidgetStore.parseEntries(null).isEmpty());
        assertTrue(ZenkaiWidgetStore.parseEntries("").isEmpty());
        assertTrue(ZenkaiWidgetStore.parseEntries("{not-json").isEmpty());
    }
}
