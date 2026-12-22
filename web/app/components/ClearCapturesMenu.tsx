import { useEffect, useRef, useState } from "react";
import { Loader2, MoreHorizontal, Trash2 } from "lucide-react";

interface ClearCapturesMenuProps {
  /** Total captured model calls, ignoring any active filters. */
  loadTotal: () => Promise<number>;
  /** Rejects when the captures could not be deleted. */
  onClear: () => Promise<void>;
}

export default function ClearCapturesMenu({
  loadTotal,
  onClear,
}: ClearCapturesMenuProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [total, setTotal] = useState<number | null>(null);
  const [isCounting, setIsCounting] = useState(false);
  const [isClearing, setIsClearing] = useState(false);
  const [error, setError] = useState("");
  const menu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const closeOnOutsideClick = (event: MouseEvent) => {
      if (!menu.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setMenuOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener("mousedown", closeOnOutsideClick);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("mousedown", closeOnOutsideClick);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [menuOpen]);

  const openConfirmation = async () => {
    setMenuOpen(false);
    // The dialog returns focus here on close; the menu item is about to unmount.
    trigger.current?.focus();
    setError("");
    setTotal(null);
    setIsCounting(true);
    dialog.current?.showModal();
    try {
      setTotal(await loadTotal());
    } catch (countError) {
      console.error("Failed to count model calls:", countError);
    } finally {
      setIsCounting(false);
    }
  };

  const confirmClear = async () => {
    setIsClearing(true);
    setError("");
    try {
      await onClear();
      dialog.current?.close();
    } catch (clearError) {
      console.error("Failed to clear captures:", clearError);
      setError("The captures could not be deleted. Please try again.");
    } finally {
      setIsClearing(false);
    }
  };

  const scope =
    total === null
      ? "every captured model call"
      : `${total.toLocaleString()} captured model ${total === 1 ? "call" : "calls"}`;

  return (
    <div ref={menu} className="relative">
      <button
        ref={trigger}
        type="button"
        onClick={() => setMenuOpen((open) => !open)}
        aria-expanded={menuOpen}
        aria-label="More actions"
        title="More actions"
        className="rounded p-1.5 text-gray-600 transition-colors hover:bg-gray-100"
      >
        <MoreHorizontal className="h-4 w-4" />
      </button>
      {menuOpen ? (
        <div className="absolute right-0 top-full z-50 mt-1 w-max rounded-lg border border-gray-200 bg-white p-1 shadow-lg">
          <button
            type="button"
            onClick={openConfirmation}
            className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-xs font-medium text-red-600 hover:bg-red-50"
          >
            <Trash2 className="h-3.5 w-3.5" /> Delete all captures…
          </button>
        </div>
      ) : null}

      <dialog
        ref={dialog}
        aria-labelledby="clear-captures-title"
        aria-describedby="clear-captures-description"
        onCancel={(event) => {
          if (isClearing) event.preventDefault();
        }}
        className="w-[min(28rem,calc(100vw-2rem))] rounded-xl border border-gray-200 bg-white p-5 text-gray-900 shadow-2xl backdrop:bg-gray-900/55"
      >
        <h2 id="clear-captures-title" className="text-base font-semibold">
          Delete all captures?
        </h2>
        <p
          id="clear-captures-description"
          className="mt-2 text-sm leading-6 text-gray-600"
        >
          {isCounting
            ? "Counting captured model calls…"
            : `This permanently deletes ${scope} and all sessions, including any hidden by filters. It cannot be undone.`}
        </p>
        {error ? (
          <p role="alert" className="mt-3 text-sm text-red-700">
            {error}
          </p>
        ) : null}
        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            disabled={isClearing}
            onClick={() => dialog.current?.close()}
            className="h-9 rounded-md border border-gray-300 px-3 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={isCounting || isClearing}
            onClick={confirmClear}
            className="inline-flex h-9 items-center gap-1.5 rounded-md bg-red-600 px-3 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50"
          >
            {isClearing ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : null}
            Delete all
          </button>
        </div>
      </dialog>
    </div>
  );
}
