import React, {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { IonIcon } from "@ionic/react";
import {
  alertCircleOutline,
  archiveOutline,
  checkmarkOutline,
  chevronDownOutline,
  chevronUpOutline,
  codeSlashOutline,
  copyOutline,
  createOutline,
  documentOutline,
  documentTextOutline,
  downloadOutline,
  expandOutline,
  filmOutline,
  imageOutline,
  lockClosedOutline,
  musicalNotesOutline,
  refreshOutline,
  trashOutline,
} from "ionicons/icons/index.js";

import { confirmLargeInMemoryDownload } from "./LargeDownloadWarning.js";
import { downloadFile } from "../services/downloader.js";
import { decryptedPreviewUrl } from "../services/previewCache.js";
import { copyText } from "../utils/clipboard.js";
import { formatDate, formatTime } from "../utils/date.js";
import { showDialog, toast } from "../utils/feedback.js";
import {
  fileExtension,
  isInlineImageSize,
  previewableImageMimeType,
} from "../utils/filePreview.js";
import { formatBytes } from "../utils/uploadProgress.js";
import "./Message.scss";

export default function Message(props) {
  switch (props.message.data.type) {
    case "text":
      return <TextMessage {...props} />;
    case "file":
      return <FileMessage {...props} />;
    default:
      return <UndecryptableMessage {...props} />;
  }
}

const FILE_KINDS = [
  {
    kind: "image",
    icon: imageOutline,
    pattern: /^(png|jpe?g|gif|webp|avif|heic|bmp|svg|ico|tiff?)$/,
  },
  { kind: "video", icon: filmOutline, pattern: /^(mp4|mov|m4v|webm|mkv|avi)$/ },
  {
    kind: "audio",
    icon: musicalNotesOutline,
    pattern: /^(mp3|wav|flac|m4a|aac|ogg|opus)$/,
  },
  {
    kind: "archive",
    icon: archiveOutline,
    pattern: /^(zip|rar|7z|tar|gz|tgz|bz2|xz|zst|iso|dmg)$/,
  },
  {
    kind: "code",
    icon: codeSlashOutline,
    pattern:
      /^(js|mjs|ts|tsx|jsx|json|py|go|rs|java|c|cpp|h|sh|rb|php|css|scss|html|yml|yaml|toml|sql)$/,
  },
  {
    kind: "document",
    icon: documentTextOutline,
    pattern: /^(pdf|docx?|xlsx?|pptx?|txt|md|rtf|csv|key|pages|numbers)$/,
  },
];

function fileKind(extension) {
  return (
    FILE_KINDS.find(({ pattern }) => pattern.test(extension)) || {
      kind: "other",
      icon: documentOutline,
    }
  );
}

// Splits text into plain runs and http(s) links. Links render as anchors with
// the URL as text, so nothing in a message can disguise where a link goes.
const URL_PATTERN = /\bhttps?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]]/gi;
function linkify(text) {
  const parts = [];
  let last = 0;
  for (const match of text.matchAll(URL_PATTERN)) {
    if (match.index > last) parts.push(text.slice(last, match.index));
    parts.push(
      <a
        key={match.index}
        href={match[0]}
        target="_blank"
        rel="noopener noreferrer nofollow"
      >
        {match[0]}
      </a>
    );
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

function messageClassName(kind, message, { groupStart, groupEnd }) {
  return [
    "message",
    `message-${kind}`,
    message.own ? "is-own" : "is-other",
    groupStart ? "group-start" : "",
    groupEnd ? "group-end" : "",
    message.deliveryStatus ? `delivery-${message.deliveryStatus}` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

// The sender and time. Shown above the first message of a run from one
// device; later messages in the run keep it for screen readers only.
function GroupHeader({ message, visible }) {
  const time = new Date(message.createdAt);
  return (
    <div className={visible ? "message-group-header" : "visually-hidden"}>
      {!message.own && (
        <span className="message-sender">
          {message.sender?.name || "Unknown device"}
        </span>
      )}
      <time dateTime={time.toISOString()} title={formatDate(time)}>
        {formatTime(time)}
      </time>
    </div>
  );
}

function MessageActions({ message, onDelete, deleting, children }) {
  const canDelete =
    onDelete && Number.isSafeInteger(message.id) && message.id > 0;
  return (
    <div
      className="message-actions"
      role="toolbar"
      aria-label="Message actions"
    >
      {children}
      {canDelete && (
        <button
          type="button"
          className="message-delete-action"
          onClick={() => onDelete(message)}
          disabled={deleting}
          aria-label={
            message.data.type === "file"
              ? `Delete ${message.data.filename}`
              : "Delete message"
          }
          title="Delete for everyone"
        >
          {deleting ? (
            <span className="spinner" aria-hidden="true" />
          ) : (
            <IonIcon icon={trashOutline} aria-hidden="true" />
          )}
        </button>
      )}
    </div>
  );
}

function DeliveryStatus({ message, onRetry, onEdit }) {
  if (message.deliveryStatus === "sending") {
    return (
      <div className="message-delivery is-sending" role="status">
        <span className="spinner" aria-hidden="true" />
        Encrypting and sending
      </div>
    );
  }
  if (message.deliveryStatus === "failed") {
    return (
      <div className="message-delivery is-failed" role="alert">
        <IonIcon icon={alertCircleOutline} aria-hidden="true" />
        Not sent
        <button type="button" onClick={() => onRetry?.(message)}>
          <IonIcon icon={refreshOutline} aria-hidden="true" />
          Retry
        </button>
        <button type="button" onClick={() => onEdit?.(message)}>
          <IonIcon icon={createOutline} aria-hidden="true" />
          Edit
        </button>
      </div>
    );
  }
  return null;
}

function TextMessage({
  message,
  groupStart,
  groupEnd,
  onRetry,
  onEdit,
  onDelete,
  deleting,
}) {
  const text = message.data.text;
  const contentId = useId();
  const viewportRef = useRef(null);
  const [isCollapsible, setIsCollapsible] = useState(null);
  const [isExpanded, setIsExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const isCollapsed = !isExpanded && isCollapsible !== false;
  const lineCount = text.split(/\r\n?|\n/).length;
  const extentLabel =
    lineCount > 1
      ? `${lineCount.toLocaleString()} lines`
      : `${text.length.toLocaleString()} characters`;

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return undefined;
    setIsExpanded(false);
    const measure = () => {
      const lineHeight = Number.parseFloat(
        window.getComputedStyle(viewport).lineHeight
      );
      setIsCollapsible(viewport.scrollHeight > lineHeight * 12 + 1);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [text]);

  const copyMessage = async () => {
    try {
      await copyText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      toast("Could not copy the message.", { tone: "error" });
    }
  };

  return (
    <article
      className={messageClassName("text", message, { groupStart, groupEnd })}
    >
      <GroupHeader message={message} visible={groupStart} />
      <div className="message-row">
        <div
          className={`message-bubble ${isCollapsible ? "has-overflow" : ""}`}
        >
          <div
            ref={viewportRef}
            className={`message-body ${
              isCollapsed ? "is-collapsed" : "is-expanded"
            }`}
          >
            <span id={contentId} className="message-text-content">
              {linkify(text)}
            </span>
          </div>
          {isCollapsible && (
            <button
              type="button"
              className="message-expand"
              onClick={() => {
                if (isExpanded) viewportRef.current?.scrollTo({ top: 0 });
                setIsExpanded((current) => !current);
              }}
              aria-expanded={isExpanded}
              aria-controls={contentId}
            >
              <IonIcon
                icon={isExpanded ? chevronUpOutline : chevronDownOutline}
                aria-hidden="true"
              />
              {isExpanded ? "Show less" : `Show all · ${extentLabel}`}
            </button>
          )}
        </div>
        <MessageActions
          message={message}
          onDelete={onDelete}
          deleting={deleting}
        >
          <button
            type="button"
            onClick={copyMessage}
            aria-label={copied ? "Copied" : "Copy message"}
            title={copied ? "Copied" : "Copy"}
          >
            <IonIcon
              icon={copied ? checkmarkOutline : copyOutline}
              aria-hidden="true"
            />
          </button>
        </MessageActions>
      </div>
      <DeliveryStatus message={message} onRetry={onRetry} onEdit={onEdit} />
    </article>
  );
}

// The trailing download icon, which turns into a progress ring.
function DownloadIndicator({ progress }) {
  if (progress === null) {
    return (
      <span className="file-download" aria-hidden="true">
        <IonIcon icon={downloadOutline} />
      </span>
    );
  }
  const circumference = 2 * Math.PI * 15;
  return (
    <span className="file-download is-downloading" aria-hidden="true">
      <svg viewBox="0 0 36 36">
        <circle cx="18" cy="18" r="15" className="track" />
        <circle
          cx="18"
          cy="18"
          r="15"
          className="value"
          strokeDasharray={circumference}
          strokeDashoffset={circumference * (1 - Math.max(0.02, progress))}
        />
      </svg>
    </span>
  );
}

function FileMessage({
  message,
  vault,
  groupStart,
  groupEnd,
  onDelete,
  deleting,
}) {
  const filename = String(message.data.filename || "file");
  const size = message.data.size;
  const extension = fileExtension(filename);
  const { kind, icon } = fileKind(extension);
  const imageMime = previewableImageMimeType(filename);
  const canPreview = Boolean(imageMime) && isInlineImageSize(size);
  const uploadId = message.data.file.uploadId;
  const [preview, setPreview] = useState(canPreview ? "loading" : "none");
  const [previewUrl, setPreviewUrl] = useState(null);
  const [progress, setProgress] = useState(null);

  useEffect(() => {
    if (!canPreview) return undefined;
    let cancelled = false;
    setPreview("loading");
    decryptedPreviewUrl(vault, message, imageMime)
      .then((url) => {
        if (cancelled) return;
        setPreviewUrl(url);
        setPreview("decrypted");
      })
      .catch((error) => {
        console.error("preview could not be decrypted", error);
        if (!cancelled) setPreview("failed");
      });
    return () => {
      cancelled = true;
    };
    // The message object changes on reconcile; the file identity does not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canPreview, imageMime, uploadId, vault]);

  const save = async () => {
    if (progress !== null) return;
    setProgress(0);
    try {
      const result = await downloadFile(vault, message, {
        onProgress: (value) => setProgress(value),
        confirmInMemory: async () => {
          setProgress(null);
          const confirmed = await confirmLargeInMemoryDownload({
            filename,
            size,
          });
          if (confirmed) setProgress(0);
          return confirmed;
        },
      });
      if (result !== "cancelled") {
        toast(`Saved “${filename}”.`, { tone: "success" });
      }
    } catch (error) {
      console.error("download failed", error);
      toast(
        error.status === 404
          ? "This file is no longer available."
          : "Could not download or decrypt the file.",
        { tone: "error" }
      );
    } finally {
      setProgress(null);
    }
  };

  const openImage = async () => {
    const result = await showDialog({
      icon: imageOutline,
      eyebrow: "Decrypted image",
      title: filename,
      size: "media",
      image: { src: previewUrl, alt: filename, variant: "lightbox" },
      showCancel: true,
      cancelLabel: "Close",
      confirmLabel: "Download",
    });
    if (result.isConfirmed) save();
  };

  const showPreview = preview === "loading" || preview === "decrypted";
  const details = [extension.toUpperCase(), formatBytes(size)]
    .filter(Boolean)
    .join(" · ");

  return (
    <article
      className={messageClassName("file", message, { groupStart, groupEnd })}
    >
      <GroupHeader message={message} visible={groupStart} />
      <div className="message-row">
        <div
          className={`message-bubble file-bubble ${
            showPreview ? "has-preview" : ""
          }`}
        >
          {showPreview && (
            <button
              type="button"
              className={`image-file-preview is-${preview}`}
              onClick={openImage}
              disabled={preview !== "decrypted"}
              aria-label={`View ${filename}`}
              aria-busy={preview !== "decrypted"}
            >
              {preview === "loading" ? (
                <span className="image-preview-placeholder">
                  <span className="spinner" aria-hidden="true" />
                  Decrypting preview…
                </span>
              ) : (
                <>
                  <img
                    src={previewUrl}
                    alt=""
                    decoding="async"
                    draggable="false"
                    onError={() => setPreview("failed")}
                  />
                  <span className="image-preview-open" aria-hidden="true">
                    <IonIcon icon={expandOutline} />
                  </span>
                </>
              )}
            </button>
          )}
          <button
            type="button"
            className="file-row file-primary-action"
            onClick={save}
            aria-label={`Download ${filename}`}
            title="Download and decrypt"
            aria-busy={progress !== null}
          >
            <span className={`file-icon kind-${kind}`} aria-hidden="true">
              <IonIcon icon={icon} />
            </span>
            <span className="file-message-copy">
              <strong>{filename}</strong>
              <span>
                {progress === null
                  ? details
                  : `Decrypting · ${Math.round(progress * 100)}%`}
              </span>
            </span>
            <DownloadIndicator progress={progress} />
          </button>
        </div>
        <MessageActions
          message={message}
          onDelete={onDelete}
          deleting={deleting}
        />
      </div>
    </article>
  );
}

function UndecryptableMessage({
  message,
  groupStart,
  groupEnd,
  onDelete,
  deleting,
}) {
  return (
    <article
      className={messageClassName("undecryptable", message, {
        groupStart,
        groupEnd,
      })}
    >
      <GroupHeader message={message} visible={groupStart} />
      <div className="message-row">
        <div className="message-bubble undecryptable-bubble">
          <span className="file-icon kind-locked" aria-hidden="true">
            <IonIcon icon={lockClosedOutline} />
          </span>
          <span className="file-message-copy">
            <strong>Can’t be decrypted</strong>
            <span>Encrypted with a different password, or damaged.</span>
          </span>
        </div>
        <MessageActions
          message={message}
          onDelete={onDelete}
          deleting={deleting}
        />
      </div>
    </article>
  );
}
