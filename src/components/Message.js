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
  chevronDownOutline,
  chevronUpOutline,
  copyOutline,
  createOutline,
  documentOutline,
  documentTextOutline,
  downloadOutline,
  expandOutline,
  imageOutline,
  lockClosedOutline,
  refreshOutline,
  timeOutline,
  trashOutline,
} from "ionicons/icons/index.js";

import { downloadFile } from "../services/downloader.js";
import { decryptedPreviewUrl } from "../services/previewCache.js";
import { copyText } from "../utils/clipboard.js";
import { formatDate } from "../utils/date.js";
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

const deliveryMeta = {
  sending: { icon: timeOutline, label: "Encrypting and sending" },
  failed: { icon: alertCircleOutline, label: "Not sent" },
};

function MessageMeta({ message, onDelete, deleting }) {
  const createdDate = new Date(message.createdAt);
  const delivery = deliveryMeta[message.deliveryStatus];
  const sender = message.own
    ? `You · ${message.sender?.name || "this device"}`
    : message.sender?.name || "Unknown device";
  return (
    <div className="message-meta">
      <span
        className={
          delivery
            ? `message-state-label ${message.deliveryStatus}`
            : "message-sender"
        }
        role={delivery ? "status" : undefined}
      >
        {delivery && <IonIcon icon={delivery.icon} aria-hidden="true" />}
        {delivery?.label || sender}
      </span>
      <div className="message-meta-actions">
        <time dateTime={createdDate.toISOString()}>
          {formatDate(createdDate)}
        </time>
        {onDelete && Number.isSafeInteger(message.id) && message.id > 0 && (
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
            aria-busy={deleting}
            title="Delete for everyone"
          >
            <IonIcon icon={trashOutline} aria-hidden="true" />
            <span>{deleting ? "Deleting…" : "Delete"}</span>
          </button>
        )}
      </div>
    </div>
  );
}

function messageClassName(kind, message, extra = "") {
  return [
    "message",
    `message-${kind}`,
    message.own ? "is-own" : "",
    message.deliveryStatus ? `delivery-${message.deliveryStatus}` : "",
    extra,
  ]
    .filter(Boolean)
    .join(" ");
}

function TextMessage({ message, onRetry, onEdit, onDelete, deleting }) {
  const text = message.data.text;
  const contentId = useId();
  const viewportRef = useRef(null);
  const [isCollapsible, setIsCollapsible] = useState(null);
  const [isExpanded, setIsExpanded] = useState(false);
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
      setIsCollapsible(viewport.scrollHeight > lineHeight * 10 + 1);
    };
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [text]);

  const copyMessage = async () => {
    try {
      await copyText(text);
      toast("Message copied.", { tone: "success" });
    } catch {
      toast("Could not copy the message.", { tone: "error" });
    }
  };

  return (
    <article className={messageClassName("text", message)}>
      <MessageMeta message={message} onDelete={onDelete} deleting={deleting} />
      <div
        className={`message-card text-message-card ${
          isCollapsible ? "has-overflow" : ""
        } ${isExpanded ? "is-expanded" : ""}`}
      >
        <div className="message-primary-action text-message-layout">
          <span className="message-type-icon" aria-hidden="true">
            <IonIcon icon={documentTextOutline} />
          </span>
          <span
            ref={viewportRef}
            className={`message-text-viewport ${
              isCollapsed ? "is-collapsed" : "is-expanded"
            }`}
          >
            <span id={contentId} className="message-text-content">
              {text}
            </span>
          </span>
          <button
            type="button"
            className="message-copy-action"
            onClick={copyMessage}
            aria-label={isCollapsible ? "Copy full message" : "Copy message"}
            title="Copy message"
          >
            <IonIcon icon={copyOutline} />
          </button>
        </div>
        {isCollapsible && (
          <button
            type="button"
            className="message-expand-action"
            onClick={() => {
              if (isExpanded) viewportRef.current?.scrollTo({ top: 0 });
              setIsExpanded((current) => !current);
            }}
            aria-expanded={isExpanded}
            aria-controls={contentId}
          >
            <span>
              <IonIcon
                icon={isExpanded ? chevronUpOutline : chevronDownOutline}
              />
              {isExpanded ? "Collapse message" : "Show full message"}
            </span>
            <small>{extentLabel}</small>
          </button>
        )}
      </div>
      {message.deliveryStatus === "failed" && (
        <div className="message-failure-actions">
          <span>The message didn’t reach the server.</span>
          <div>
            <button type="button" onClick={() => onEdit?.(message)}>
              <IonIcon icon={createOutline} />
              Edit
            </button>
            <button
              type="button"
              className="retry-message"
              onClick={() => onRetry?.(message)}
            >
              <IonIcon icon={refreshOutline} />
              Retry
            </button>
          </div>
        </div>
      )}
    </article>
  );
}

function FileMessage({ message, vault, onDelete, deleting }) {
  const filename = String(message.data.filename || "file");
  const size = message.data.size;
  const extension = fileExtension(filename).toUpperCase();
  const imageMime = previewableImageMimeType(filename);
  const canPreview = Boolean(imageMime) && isInlineImageSize(size);
  const uploadId = message.data.file.uploadId;
  const [preview, setPreview] = useState(canPreview ? "loading" : "none");
  const [previewUrl, setPreviewUrl] = useState(null);
  const [download, setDownload] = useState(null);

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
    if (download) return;
    setDownload({ progress: 0 });
    try {
      const result = await downloadFile(vault, message, {
        onProgress: (progress) => setDownload({ progress }),
      });
      if (result !== "cancelled") {
        toast(`Decrypted “${filename}”.`, { tone: "success" });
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
      setDownload(null);
    }
  };

  const openImage = async () => {
    const result = await showDialog({
      icon: imageOutline,
      eyebrow: "Decrypted image",
      title: filename,
      size: "wide",
      image: { src: previewUrl, alt: filename, variant: "lightbox" },
      showCancel: true,
      cancelLabel: "Close",
      confirmLabel: "Download",
    });
    if (result.isConfirmed) save();
  };

  const percent = download ? Math.round(download.progress * 100) : 0;
  const details = `${extension ? `${extension} · ` : ""}${formatBytes(size)}`;

  return (
    <article className={messageClassName("file", message)}>
      <MessageMeta message={message} onDelete={onDelete} deleting={deleting} />
      <div
        className={`message-card file-message-card ${
          preview !== "none" && preview !== "failed" ? "has-image-preview" : ""
        }`}
      >
        {(preview === "loading" || preview === "decrypted") && (
          <button
            type="button"
            className={`image-file-preview is-${preview}`}
            onClick={openImage}
            disabled={preview !== "decrypted"}
            aria-label={`Open image ${filename}`}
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
                  alt={`Preview of ${filename}`}
                  decoding="async"
                  draggable="false"
                  onError={() => setPreview("failed")}
                />
                <span className="image-preview-open" aria-hidden="true">
                  <IonIcon icon={expandOutline} />
                  View
                </span>
              </>
            )}
          </button>
        )}
        <button
          type="button"
          className="message-primary-action file-primary-action"
          onClick={save}
          aria-label={`Download ${filename}`}
          title={`Download and decrypt ${filename}`}
          aria-busy={Boolean(download)}
        >
          <span className="message-type-icon" aria-hidden="true">
            <IonIcon icon={imageMime ? imageOutline : documentOutline} />
          </span>
          <span className="file-message-copy">
            <strong>{filename}</strong>
            <span>{download ? `Decrypting… ${percent}%` : details}</span>
            {download && (
              <span className="file-download-track" aria-hidden="true">
                <span style={{ width: `${percent}%` }} />
              </span>
            )}
          </span>
          <span className="message-trailing-icon" aria-hidden="true">
            {download ? (
              <span className="spinner" />
            ) : (
              <IonIcon icon={downloadOutline} />
            )}
          </span>
        </button>
      </div>
    </article>
  );
}

function UndecryptableMessage({ message, onDelete, deleting }) {
  return (
    <article className={messageClassName("undecryptable", message)}>
      <MessageMeta message={message} onDelete={onDelete} deleting={deleting} />
      <div className="message-card">
        <div className="message-primary-action undecryptable-layout">
          <span className="message-type-icon" aria-hidden="true">
            <IonIcon icon={lockClosedOutline} />
          </span>
          <span className="file-message-copy">
            <strong>This item can’t be decrypted</strong>
            <span>
              It may have been encrypted with a different password, or it was
              damaged.
            </span>
          </span>
        </div>
      </div>
    </article>
  );
}
