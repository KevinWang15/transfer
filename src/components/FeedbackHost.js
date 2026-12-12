import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { IonIcon } from "@ionic/react";
import {
  alertCircleOutline,
  checkmarkCircleOutline,
  closeOutline,
  informationCircleOutline,
  notificationsOutline,
} from "ionicons/icons/index.js";
import { subscribeToFeedback } from "../utils/feedback.js";
import "./FeedbackHost.scss";

const toneIcons = {
  danger: alertCircleOutline,
  error: alertCircleOutline,
  success: checkmarkCircleOutline,
  warning: alertCircleOutline,
  info: informationCircleOutline,
  neutral: notificationsOutline,
};

export default function FeedbackHost() {
  const [dialogs, setDialogs] = useState([]);
  const [toasts, setToasts] = useState([]);

  useEffect(
    () =>
      subscribeToFeedback((event) => {
        if (event.type === "dialog") {
          setDialogs((current) => [...current, event.dialog]);
        } else if (event.type === "toast") {
          setToasts((current) => [...current, event.toast].slice(-4));
        }
      }),
    []
  );

  const dismissToast = useCallback((id) => {
    setToasts((current) => current.filter((toast) => toast.id !== id));
  }, []);

  const resolveDialog = useCallback((id, result) => {
    setDialogs((current) => {
      current.find((candidate) => candidate.id === id)?.resolve(result);
      return current.filter((candidate) => candidate.id !== id);
    });
  }, []);

  // Dialogs and toasts are separate layers in fixed places, outside the
  // page: opening a dialog never moves, and so never re-creates, a toast.
  // While a dialog is open the page is inert, but the toasts stay usable.
  const [host] = useState(() => document.createElement("div"));
  useEffect(() => {
    host.className = "feedback-host";
    document.body.append(host);
    return () => host.remove();
  }, [host]);

  return createPortal(
    <>
      {dialogs[0] && (
        <FeedbackDialog
          dialog={dialogs[0]}
          key={dialogs[0].id}
          host={host}
          onResolve={resolveDialog}
        />
      )}
      <div
        className="feedback-toast-region"
        aria-label="Notifications"
        aria-live="polite"
      >
        {toasts.map((toast) => (
          <FeedbackToast
            toast={toast}
            key={toast.id}
            onDismiss={dismissToast}
          />
        ))}
      </div>
    </>,
    host
  );
}

// Makes everything on the page except the feedback layers inert: it can't
// be clicked, focused or read by assistive technology. Returns the undo.
function makePageInert(host) {
  const made = [...document.body.children].filter(
    (element) => element !== host && !element.inert
  );
  for (const element of made) element.inert = true;
  return () => {
    for (const element of made) element.inert = false;
  };
}

function FeedbackToast({ toast, onDismiss }) {
  const [paused, setPaused] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const timeoutRef = useRef(null);
  const remainingRef = useRef(toast.duration);
  const startedAtRef = useRef(Date.now());

  const dismiss = useCallback(() => {
    if (leaving) return;
    window.clearTimeout(timeoutRef.current);
    setLeaving(true);
    window.setTimeout(() => onDismiss(toast.id), 180);
  }, [leaving, onDismiss, toast.id]);

  const resume = useCallback(() => {
    if (!paused) return;
    setPaused(false);
    startedAtRef.current = Date.now();
    timeoutRef.current = window.setTimeout(dismiss, remainingRef.current);
  }, [dismiss, paused]);

  const pause = useCallback(() => {
    if (paused) return;
    window.clearTimeout(timeoutRef.current);
    remainingRef.current = Math.max(
      0,
      remainingRef.current - (Date.now() - startedAtRef.current)
    );
    setPaused(true);
  }, [paused]);

  useEffect(() => {
    if (leaving) return undefined;
    startedAtRef.current = Date.now();
    timeoutRef.current = window.setTimeout(dismiss, remainingRef.current);
    return () => window.clearTimeout(timeoutRef.current);
  }, [dismiss, leaving]);

  return (
    <article
      className={`feedback-toast tone-${toast.tone} ${
        leaving ? "is-leaving" : ""
      }`}
      role={toast.tone === "error" ? "alert" : "status"}
      onMouseEnter={pause}
      onMouseLeave={resume}
    >
      <span className="feedback-toast-icon" aria-hidden="true">
        <IonIcon icon={toneIcons[toast.tone] || toneIcons.neutral} />
      </span>
      <span className="feedback-toast-copy">{toast.message}</span>
      <button type="button" onClick={dismiss} aria-label="Dismiss notification">
        <IonIcon icon={closeOutline} />
      </button>
      <span
        className={`feedback-toast-timer ${paused ? "is-paused" : ""}`}
        style={{ animationDuration: `${toast.duration}ms` }}
        aria-hidden="true"
      />
    </article>
  );
}

function FeedbackDialog({ dialog, host, onResolve }) {
  const { options } = dialog;
  const dialogRef = useRef(null);
  const inputRef = useRef(null);
  const confirmRef = useRef(null);
  const cancelRef = useRef(null);
  const closeRef = useRef(null);
  const [inputValue, setInputValue] = useState("");
  const [validationError, setValidationError] = useState("");
  // Seconds until the confirm button can be pressed (options.confirmDelay).
  const [wait, setWait] = useState(options.confirmDelay || 0);
  const dismissible = options.dismissible !== false;
  const titleId = `feedback-dialog-title-${dialog.id}`;
  const descriptionId = `feedback-dialog-description-${dialog.id}`;
  const errorId = `feedback-dialog-error-${dialog.id}`;

  const dismiss = useCallback(() => {
    if (dismissible) onResolve(dialog.id, { isConfirmed: false, value: null });
  }, [dialog.id, dismissible, onResolve]);

  useEffect(() => {
    if (wait <= 0) return undefined;
    const timer = window.setTimeout(() => setWait((value) => value - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [wait]);

  // Once the wait is over, the confirm button takes focus.
  const waited = Boolean(options.confirmDelay) && wait === 0;
  useEffect(() => {
    if (waited) confirmRef.current?.focus();
  }, [waited]);

  const confirm = () => {
    if (wait > 0) return;
    const error = options.validate?.(inputValue);
    if (error) {
      setValidationError(error);
      inputRef.current?.focus();
      return;
    }
    onResolve(dialog.id, { isConfirmed: true, value: inputValue });
  };

  useEffect(() => {
    const element = dialogRef.current;
    const restoreFocus = document.activeElement;
    const restorePage = makePageInert(host);
    // Destructive dialogs focus the safe choice first. A dialog whose only
    // button is still waiting takes focus itself.
    const preferred =
      options.tone === "danger" ? cancelRef.current : confirmRef.current;
    const target = [inputRef.current, preferred, closeRef.current].find(
      (candidate) => candidate && !candidate.disabled
    );
    (target || element).focus();
    return () => {
      restorePage();
      restoreFocus?.focus?.();
    };
  }, [host, options.tone]);

  // Escape dismisses, wherever focus is.
  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      dismiss();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [dismiss]);

  const tone = options.tone || "neutral";
  const icon = options.icon || toneIcons[tone] || toneIcons.neutral;
  const hasFooter = !options.hideConfirm || options.showCancel;

  return (
    <div className={`feedback-dialog-layer size-${options.size || "default"}`}>
      <div
        className="feedback-dialog-backdrop"
        aria-hidden="true"
        onMouseDown={dismiss}
      />
      <dialog
        ref={dialogRef}
        open
        aria-modal="true"
        tabIndex={-1}
        className={`feedback-dialog tone-${tone} size-${
          options.size || "default"
        }`}
        aria-labelledby={titleId}
        aria-describedby={options.description ? descriptionId : undefined}
      >
        <form
          method="dialog"
          className="feedback-dialog-surface"
          onSubmit={(event) => {
            event.preventDefault();
            confirm();
          }}
        >
          {dismissible && (
            <button
              ref={closeRef}
              type="button"
              className="feedback-dialog-close"
              onClick={dismiss}
              aria-label="Close dialog"
            >
              <IonIcon icon={closeOutline} />
            </button>
          )}

          <div className="feedback-dialog-heading">
            <span className="feedback-dialog-icon" aria-hidden="true">
              <IonIcon icon={icon} />
            </span>
            <div>
              {options.eyebrow && <span>{options.eyebrow}</span>}
              <h2 id={titleId}>{options.title}</h2>
            </div>
          </div>

          {options.description && (
            <p id={descriptionId} className="feedback-dialog-description">
              {options.description}
            </p>
          )}

          {options.image && (
            <div
              className={`feedback-dialog-image ${
                options.image.variant || "preview"
              }`}
            >
              <img src={options.image.src} alt={options.image.alt || ""} />
            </div>
          )}

          {options.input && (
            <label className="feedback-dialog-field">
              <span>{options.input.label}</span>
              <input
                ref={inputRef}
                type="text"
                value={inputValue}
                placeholder={options.input.placeholder}
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                maxLength={options.input.maxLength}
                aria-invalid={Boolean(validationError)}
                aria-describedby={validationError ? errorId : undefined}
                onChange={(event) => {
                  setInputValue(event.target.value);
                  setValidationError("");
                }}
              />
              {validationError && (
                <span
                  id={errorId}
                  className="feedback-dialog-error"
                  role="alert"
                >
                  <IonIcon icon={alertCircleOutline} />
                  {validationError}
                </span>
              )}
            </label>
          )}

          {options.content && (
            <div className="feedback-dialog-content">{options.content}</div>
          )}

          {hasFooter && (
            <div className="feedback-dialog-actions">
              {options.showCancel && (
                <button
                  ref={cancelRef}
                  type="button"
                  className="secondary"
                  onClick={dismiss}
                >
                  {options.cancelLabel || "Cancel"}
                </button>
              )}
              {!options.hideConfirm && (
                <button
                  ref={confirmRef}
                  type="submit"
                  className={`primary ${wait > 0 ? "is-waiting" : ""}`}
                  disabled={wait > 0}
                >
                  {options.confirmLabel || "Continue"}
                  {wait > 0 && (
                    <span className="feedback-dialog-countdown">{wait}</span>
                  )}
                </button>
              )}
            </div>
          )}
        </form>
      </dialog>
    </div>
  );
}
