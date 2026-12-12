import { useEffect } from "react";
import { IonIcon } from "@ionic/react";
import {
  downloadOutline,
  hourglassOutline,
  timeOutline,
  warningOutline,
} from "ionicons/icons/index.js";

import ApiClient from "../apiclient/apiClient.js";
import { formatDuration } from "../utils/date.js";
import { showDialog } from "../utils/feedback.js";
import "./FirstVisitNotice.scss";

export const NOTICE_STORAGE_KEY = "transfer.notice-acknowledged";

function storage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function acknowledged() {
  try {
    return storage()?.getItem(NOTICE_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function acknowledge() {
  try {
    storage()?.setItem(NOTICE_STORAGE_KEY, "1");
  } catch {
    // Without storage the notice shows again next time.
  }
}

// Tells a browser's first visitor that Transfer moves files and doesn't
// keep them, with the server's actual retention rules. The button unlocks
// after a short countdown, so the notice gets read.
function noticeContent({ ttl, maxMessages, emptySessionTtl }) {
  return (
    <ul className="first-visit-rules">
      <li>
        <IonIcon icon={timeOutline} aria-hidden="true" />
        <span>
          <strong>
            Messages and files are deleted after {formatDuration(ttl)}
          </strong>
          They’re deleted automatically, counted from when they were sent. A
          session keeps only its latest {maxMessages} items.
        </span>
      </li>
      <li>
        <IonIcon icon={hourglassOutline} aria-hidden="true" />
        <span>
          <strong>
            Empty sessions are deleted after {formatDuration(emptySessionTtl)}
          </strong>
          A session with no messages that nobody opens for{" "}
          {formatDuration(emptySessionTtl)} is deleted, and its link stops
          working.
        </span>
      </li>
      <li>
        <IonIcon icon={downloadOutline} aria-hidden="true" />
        <span>
          <strong>Keep your own copies</strong>
          Anything deleted is gone for good. No one can recover it, and no one
          can recover a lost session password.
        </span>
      </li>
    </ul>
  );
}

export default function FirstVisitNotice() {
  useEffect(() => {
    if (acknowledged()) return undefined;
    let cancelled = false;
    ApiClient.getConfig()
      .then(async ({ retention }) => {
        if (cancelled || acknowledged()) return;
        const result = await showDialog({
          icon: warningOutline,
          tone: "warning",
          eyebrow: "Before you start",
          title: "Transfer moves files. It doesn’t store them.",
          description:
            "Use it to send files and notes between devices, then save what you need somewhere else.",
          content: noticeContent(retention),
          confirmLabel: "I understand",
          confirmDelay: 3,
          dismissible: false,
        });
        if (result.isConfirmed) acknowledge();
      })
      // The server is unreachable; the notice shows on a later visit.
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  return null;
}
