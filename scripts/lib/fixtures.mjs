// Builds sample files inside the page, so tests don't need files on the
// browser's filesystem, and adds them through the real drag-and-drop path.

export const sampleFilesScript = `(() => {
  window.__transferFixtures = {
    async image() {
      const canvas = document.createElement('canvas');
      canvas.width = 1200;
      canvas.height = 720;
      const context = canvas.getContext('2d');
      const gradient = context.createLinearGradient(0, 0, 1200, 720);
      gradient.addColorStop(0, '#2a0f13');
      gradient.addColorStop(1, '#d42a3c');
      context.fillStyle = gradient;
      context.fillRect(0, 0, 1200, 720);
      context.fillStyle = 'rgba(5, 5, 5, 0.78)';
      context.fillRect(80, 80, 1040, 560);
      context.fillStyle = '#d42a3c';
      context.font = 'bold 76px sans-serif';
      context.fillText('Launch board', 140, 230);
      context.fillStyle = '#f4f4f0';
      context.font = '38px sans-serif';
      ['Brand assets   ✓', 'Release notes  ✓', 'Launch film    72%'].forEach(
        (line, index) => context.fillText(line, 140, 340 + index * 74)
      );
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      return new File([blob], 'launch-board.png', { type: 'image/png', lastModified: Date.now() });
    },
    pdf() {
      const body = '%PDF-1.4\\n' + 'release notes '.repeat(12000) + '\\n%%EOF';
      return new File([body], 'release-notes.pdf', { type: 'application/pdf', lastModified: Date.now() });
    },
    pattern(size, name) {
      const bytes = new Uint8Array(size);
      for (let index = 0; index < size; index += 1) {
        bytes[index] = (index * 31 + (index >>> 9)) & 255;
      }
      // A fixed modification time, so picking "the same file" again resumes.
      return new File([bytes], name, { type: 'application/octet-stream', lastModified: 1700000000000 });
    },
    random(size, name) {
      const bytes = new Uint8Array(size);
      for (let offset = 0; offset < size; offset += 65536) {
        crypto.getRandomValues(bytes.subarray(offset, offset + 65536));
      }
      return new File([bytes], name, { type: 'application/octet-stream', lastModified: Date.now() });
    },
  };
  return true;
})()`;

export async function addFiles(page, kinds) {
  await page.evaluate(`(async () => {
    const fixtures = window.__transferFixtures;
    const files = [];
    for (const kind of ${JSON.stringify(kinds)}) {
      files.push(Array.isArray(kind) ? fixtures[kind[0]](...kind.slice(1)) : await fixtures[kind]());
    }
    const transfer = new DataTransfer();
    for (const file of await Promise.all(files)) transfer.items.add(file);
    for (const type of ['dragenter', 'drop']) {
      document.dispatchEvent(new DragEvent(type, { dataTransfer: transfer, bubbles: true, cancelable: true }));
    }
    return true;
  })()`);
}

// Same bytes as the in-page `pattern` fixture, for checking downloads.
export function patternBytes(size) {
  const bytes = new Uint8Array(size);
  for (let index = 0; index < size; index += 1) {
    bytes[index] = (index * 31 + (index >>> 9)) & 255;
  }
  return bytes;
}

// A fresh browser profile first sees the retention notice. Waits out its
// countdown and accepts it.
export async function acknowledgeNotice(page) {
  await page.waitFor(
    "!!document.querySelector('.feedback-dialog .first-visit-rules')",
    "first-visit notice",
    15000
  );
  await page.waitFor(
    "document.querySelector('.feedback-dialog-actions .primary')?.disabled === false",
    "notice countdown",
    10000
  );
  await page.click(".feedback-dialog-actions .primary");
  await page.waitFor(
    "!document.querySelector('.first-visit-rules')",
    "notice to close"
  );
}
