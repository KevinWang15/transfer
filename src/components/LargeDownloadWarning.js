import { IonIcon } from "@ionic/react";
import {
  desktopOutline,
  terminalOutline,
  warningOutline,
} from "ionicons/icons/index.js";

import { showDialog } from "../utils/feedback.js";
import { formatBytes } from "../utils/uploadProgress.js";

// Asks before a large file is decrypted in memory, in browsers that can't
// stream a download to disk. Resolves to true to go ahead.
export async function confirmLargeInMemoryDownload({ filename, size }) {
  const result = await showDialog({
    icon: warningOutline,
    tone: "warning",
    eyebrow: "Large download",
    title: "This browser has to hold the whole file in memory",
    description: `“${filename}” is ${formatBytes(
      size
    )}. This browser can’t save a decrypted file while it downloads, so it decrypts all of it in memory first. With a file this large, the download may fail or the tab may close, especially on phones and tablets.`,
    content: (
      <ul className="notice-list">
        <li>
          <IonIcon icon={desktopOutline} aria-hidden="true" />
          <span>
            <strong>Use Chrome, Edge or Firefox on a computer</strong>
            In a normal window, not a private one, they decrypt the file as it
            downloads and save it straight to disk, at any size.
          </span>
        </li>
        <li>
          <IonIcon icon={terminalOutline} aria-hidden="true" />
          <span>
            <strong>Or download it from a terminal</strong>
            The command-line API streams the file to disk. The API button at the
            top of this session shows the commands.
          </span>
        </li>
      </ul>
    ),
    showCancel: true,
    cancelLabel: "Cancel",
    confirmLabel: "Download anyway",
  });
  return result.isConfirmed;
}
