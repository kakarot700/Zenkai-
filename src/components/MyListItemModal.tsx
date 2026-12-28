import React, { useEffect, useState } from "react";
import { BsArrowRepeat, BsJournalText, BsPlusLg, BsTagsFill, BsX } from "react-icons/bs";
import Sheet from "@/components/Sheet";
import { BlackPill, IconBadge } from "@/components/ui";
import useUserList, { getEntry, STATUS_META, type ListStatus } from "@/lib/userlist";

interface MyListItemModalProps {
  item: { id: string; title: string; cover: string | null } | null;
  onClose: () => void;
}

const SUGGESTED_TAGS = ["Masterpiece", "Cozy", "Sakuga", "Weekend Binge", "Rewatchable", "Hidden Gem"];

const MyListItemModal: React.FC<MyListItemModalProps> = ({ item, onClose }) => {
  const entries = useUserList((s) => s.entries);
  const setStatus = useUserList((s) => s.setStatus);
  const setRating = useUserList((s) => s.setRating);
  const addTag = useUserList((s) => s.addTag);
  const removeTag = useUserList((s) => s.removeTag);
  const setRewatchCount = useUserList((s) => s.setRewatchCount);
  const setNotes = useUserList((s) => s.setNotes);

  const entry = item ? getEntry(entries, item.id) : undefined;
  const [tagInput, setTagInput] = useState("");
  const [notesDraft, setNotesDraft] = useState(entry?.notes ?? "");

  useEffect(() => {
    setNotesDraft(entry?.notes ?? "");
    setTagInput("");
  }, [item?.id, entry?.notes]);

  if (!item) return null;

  const tags = entry?.tags ?? [];
  const rewatchCount = entry?.rewatchCount ?? 0;

  const handleAddTag = (raw: string) => {
    const clean = raw.trim();
    if (!clean) return;
    addTag(item.id, clean);
    setTagInput("");
  };

  const handleSaveNotes = () => {
    setNotes(item.id, notesDraft);
    onClose();
  };

  return (
    <Sheet
      open={Boolean(item)}
      onClose={onClose}
      eyebrow="My List Details"
      title={item.title}
      icon={
        <IconBadge tone="accent">
          <BsTagsFill size={12} />
        </IconBadge>
      }
      footer={
        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="press rounded-full bg-white/10 px-4 py-2 text-[12.5px] font-semibold text-white/80 transition hover:bg-white/20"
          >
            Cancel
          </button>
          <BlackPill onClick={handleSaveNotes}>Save changes</BlackPill>
        </div>
      }
    >
      <div className="space-y-5" data-testid="mylist-item-modal">
        {/* Status & Rating quick selectors */}
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-[0.09em] text-white/55">
              Shelf
            </p>
            <div className="flex flex-wrap gap-1.5">
              {(Object.keys(STATUS_META) as ListStatus[]).map((st) => (
                <button
                  key={st}
                  type="button"
                  onClick={() => setStatus(item.id, entry?.status === st ? null : st)}
                  className={`press rounded-full px-2.5 py-1 text-[11.5px] font-semibold transition ${
                    entry?.status === st
                      ? "glass liquid-primary text-[var(--ink)]"
                      : "bg-white/[0.06] text-white/75 hover:bg-white/15"
                  }`}
                >
                  {STATUS_META[st].label}
                </button>
              ))}
            </div>
          </div>

          <div>
            <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-[0.09em] text-white/55">
              Your Rating
            </p>
            <div className="flex flex-wrap gap-1">
              {[10, 9, 8, 7, 6, 5].map((score) => (
                <button
                  key={score}
                  type="button"
                  onClick={() => setRating(item.id, entry?.rating === score ? null : score)}
                  className={`tnum press rounded-full px-2.5 py-1 text-[11.5px] font-semibold transition ${
                    entry?.rating === score
                      ? "bg-amber-400/25 text-amber-300 ring-1 ring-amber-300/40"
                      : "bg-white/[0.06] text-white/75 hover:bg-white/15"
                  }`}
                >
                  ★ {score}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Rewatch counter */}
        <div className="flex items-center justify-between rounded-[16px] border border-white/[0.08] bg-white/[0.04] px-3.5 py-3">
          <div className="flex items-center gap-2.5">
            <BsArrowRepeat size={15} className="text-[var(--accent)]" />
            <div>
              <p className="text-[13px] font-semibold text-white">Rewatch counter</p>
              <p className="text-[11.5px] text-[var(--ink-soft)]">
                Track how many times you've rewatched this series
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              aria-label="Decrease rewatch count"
              onClick={() => setRewatchCount(item.id, Math.max(0, rewatchCount - 1))}
              className="press flex h-8 w-8 items-center justify-center rounded-full bg-white/10 text-[15px] font-bold text-white transition hover:bg-white/20"
            >
              −
            </button>
            <span
              data-testid="rewatch-count-value"
              className="tnum min-w-[28px] text-center text-[14px] font-bold text-white"
            >
              {rewatchCount}
            </span>
            <button
              type="button"
              aria-label="Increase rewatch count"
              onClick={() => setRewatchCount(item.id, rewatchCount + 1)}
              className="press flex h-8 w-8 items-center justify-center rounded-full bg-[var(--accent)]/25 text-[15px] font-bold text-[var(--accent)] transition hover:bg-[var(--accent)]/35"
            >
              +
            </button>
          </div>
        </div>

        {/* Custom Collections / Tags */}
        <div>
          <p className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.09em] text-white/55">
            <BsTagsFill size={10} />
            Collections & Tags
          </p>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              handleAddTag(tagInput);
            }}
            className="flex items-center gap-2"
          >
            <input
              type="text"
              value={tagInput}
              onChange={(e) => setTagInput(e.target.value)}
              placeholder="Add custom tag (e.g. Cozy, Sakuga)…"
              aria-label="Add custom tag"
              maxLength={32}
              className="h-9 flex-1 rounded-full border border-white/15 bg-white/[0.06] px-3.5 text-[12.5px] text-white placeholder:text-white/40 focus:border-[var(--accent)] focus:outline-none"
            />
            <button
              type="submit"
              className="press inline-flex h-9 items-center gap-1 rounded-full bg-white/15 px-3.5 text-[12px] font-semibold text-white transition hover:bg-white/25"
            >
              <BsPlusLg size={11} />
              Add
            </button>
          </form>

          {tags.length > 0 && (
            <div className="mt-2.5 flex flex-wrap gap-1.5" data-testid="active-tags-list">
              {tags.map((tag) => (
                <span
                  key={tag}
                  className="inline-flex items-center gap-1 rounded-full bg-[var(--accent)]/20 px-2.5 py-1 text-[11.5px] font-semibold text-[var(--accent)]"
                >
                  {tag}
                  <button
                    type="button"
                    aria-label={`Remove tag ${tag}`}
                    onClick={() => removeTag(item.id, tag)}
                    className="rounded-full p-0.5 transition hover:bg-white/20"
                  >
                    <BsX size={12} />
                  </button>
                </span>
              ))}
            </div>
          )}

          <div className="mt-2.5 flex flex-wrap gap-1.5">
            {SUGGESTED_TAGS.filter(
              (s) => !tags.some((t) => t.toLowerCase() === s.toLowerCase())
            ).map((suggestion) => (
              <button
                key={suggestion}
                type="button"
                onClick={() => handleAddTag(suggestion)}
                className="press rounded-full bg-white/[0.05] px-2.5 py-1 text-[11px] text-white/65 transition hover:bg-white/12 hover:text-white"
              >
                + {suggestion}
              </button>
            ))}
          </div>
        </div>

        {/* Private Notes */}
        <div>
          <label
            htmlFor="mylist-private-notes"
            className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.09em] text-white/55"
          >
            <BsJournalText size={10} />
            Private Notes
          </label>
          <textarea
            id="mylist-private-notes"
            rows={3}
            maxLength={500}
            value={notesDraft}
            onChange={(e) => setNotesDraft(e.target.value)}
            placeholder="Write a quick review, favorite episode, or reminder for yourself…"
            className="w-full rounded-[16px] border border-white/15 bg-white/[0.06] p-3 text-[12.5px] text-white placeholder:text-white/40 focus:border-[var(--accent)] focus:outline-none"
          />
          <p className="mt-1 text-right text-[10.5px] text-white/40">
            {notesDraft.length}/500
          </p>
        </div>
      </div>
    </Sheet>
  );
};

export default MyListItemModal;
