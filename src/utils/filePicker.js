// Opens native file pickers for the session page.
//
// iOS Safari is strict about file inputs: the input must be in the document
// and clicked synchronously within the user's gesture, and its File objects
// stay readable only while the input that produced them is attached. So each
// opening gets its own input, which is kept until its files have been queued.
export function createFilePicker(container, onFiles, onError) {
  const selections = new Set();
  let pendingPicker = null;
  let disposed = false;

  function release(selection) {
    selection.input.removeEventListener("input", selection.accept);
    selection.input.removeEventListener("change", selection.accept);
    selection.input.removeEventListener("cancel", selection.cancel);
    selection.input.remove();
    selections.delete(selection);
    if (pendingPicker === selection) pendingPicker = null;
  }

  return {
    open() {
      if (disposed || !container?.isConnected) return false;

      // A new user gesture means any earlier, unsubmitted picker was dismissed.
      // Not every browser emits cancel when the native picker closes.
      if (pendingPicker) release(pendingPicker);

      const input = container.ownerDocument.createElement("input");
      input.type = "file";
      input.multiple = true;
      input.className = "session-file-input";
      input.tabIndex = -1;
      input.setAttribute("aria-hidden", "true");

      const selection = { input, accepted: false };
      // Browsers differ in which of `input` and `change` they fire, so listen
      // to both and enqueue each selection only once.
      selection.accept = () => {
        if (selection.accepted || disposed) return;
        const files = Array.from(input.files || []);
        if (!files.length) return;
        selection.accepted = true;
        pendingPicker = null;
        Promise.resolve()
          .then(() => !disposed && onFiles(files))
          .catch((error) => !disposed && onError(error))
          .finally(() => release(selection));
      };
      selection.cancel = () => {
        if (!selection.accepted) release(selection);
      };

      selections.add(selection);
      pendingPicker = selection;
      input.addEventListener("input", selection.accept);
      input.addEventListener("change", selection.accept);
      input.addEventListener("cancel", selection.cancel);
      container.appendChild(input);
      try {
        input.click();
      } catch (error) {
        release(selection);
        onError(error);
        return false;
      }
      return true;
    },

    dispose() {
      disposed = true;
      selections.forEach(release);
    },
  };
}
