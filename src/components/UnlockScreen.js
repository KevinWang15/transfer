import React, { useEffect, useId, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { IonIcon } from "@ionic/react";
import {
  addOutline,
  alertCircleOutline,
  arrowBackOutline,
  copyOutline,
  eyeOffOutline,
  eyeOutline,
  helpCircleOutline,
  informationCircleOutline,
  keyOutline,
  lockClosedOutline,
  refreshOutline,
  sparklesOutline,
  warningOutline,
} from "ionicons/icons/index.js";

import { createSessionId } from "../crypto/keys.js";
import ApiClient from "../apiclient/apiClient.js";
import { formatDuration } from "../utils/date.js";

import { unlockWithPassword } from "../services/sessionAccess.js";
import { MIN_PASSWORD_LENGTH } from "../shared/protocol.js";
import { loadPasswordStrength, suggestPassword } from "../utils/password.js";
import { copyText } from "../utils/clipboard.js";
import { sessionUrl } from "../utils/sessionLinks.js";
import { toast } from "../utils/feedback.js";
import Brand from "./Brand.js";
import "./UnlockScreen.scss";

function SessionChip({ sessionId }) {
  const copyLink = async () => {
    try {
      await copyText(sessionUrl(sessionId));
      toast("Session link copied.", { tone: "success" });
    } catch {
      toast("Could not copy the session link.", { tone: "error" });
    }
  };
  return (
    <div className="unlock-session-chip">
      <span>Session</span>
      <code title={sessionId}>{sessionId}</code>
      <button
        type="button"
        onClick={copyLink}
        aria-label="Copy session link"
        title="Copy session link"
      >
        <IonIcon icon={copyOutline} aria-hidden="true" />
      </button>
    </div>
  );
}

function PasswordField({
  id,
  label,
  value,
  onChange,
  visible,
  onToggle,
  autoComplete,
  inputRef,
  invalid,
  describedBy,
}) {
  return (
    <div className="unlock-field">
      <label htmlFor={id}>{label}</label>
      <div className="unlock-input">
        <IonIcon icon={keyOutline} aria-hidden="true" />
        <input
          ref={inputRef}
          id={id}
          type={visible ? "text" : "password"}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          autoComplete={autoComplete}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          maxLength={1024}
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy}
        />
        {onToggle && (
          <button
            type="button"
            onClick={onToggle}
            aria-label={visible ? "Hide password" : "Show password"}
            aria-pressed={visible}
            title={visible ? "Hide password" : "Show password"}
          >
            <IonIcon icon={visible ? eyeOffOutline : eyeOutline} />
          </button>
        )}
      </div>
    </div>
  );
}

export default function UnlockScreen({
  sessionId,
  lookup,
  notice,
  onUnlocked,
}) {
  const creating = !lookup.room.exists;
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [visible, setVisible] = useState(false);
  const [remember, setRemember] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const passwordRef = useRef(null);
  const formId = useId();
  const errorId = `${formId}-error`;
  const [rateStrength, setRateStrength] = useState(null);
  useEffect(() => {
    if (!creating) return undefined;
    let cancelled = false;
    loadPasswordStrength()
      .then((rate) => !cancelled && setRateStrength(() => rate))
      .catch((error) => console.warn("password strength unavailable", error));
    return () => {
      cancelled = true;
    };
  }, [creating]);
  const strength = rateStrength
    ? rateStrength(password, [sessionId])
    : { score: 0, label: "" };

  useEffect(() => {
    passwordRef.current?.focus();
  }, []);

  const suggest = () => {
    const suggestion = suggestPassword();
    setPassword(suggestion);
    setConfirmation(suggestion);
    setVisible(true);
    setError("");
  };

  const submit = async (event) => {
    event.preventDefault();
    if (busy) return;
    if (!password) {
      setError("Enter the session password.");
      passwordRef.current?.focus();
      return;
    }
    if (creating) {
      if (password.length < MIN_PASSWORD_LENGTH) {
        setError(`Use at least ${MIN_PASSWORD_LENGTH} characters.`);
        passwordRef.current?.focus();
        return;
      }
      if (password !== confirmation) {
        setError("The passwords don't match.");
        return;
      }
    }

    setBusy(true);
    setError("");
    try {
      const result = await unlockWithPassword(sessionId, lookup, password, {
        remember,
      });
      if (result.created) {
        toast("Session created. Share the link and the password separately.", {
          tone: "success",
          duration: 5000,
        });
      }
      onUnlocked(result);
    } catch (failure) {
      setBusy(false);
      if (failure.code === "INCORRECT_PASSWORD") {
        setError("That password is incorrect.");
        setPassword("");
        window.requestAnimationFrame(() => passwordRef.current?.focus());
      } else if (failure.code === "TOO_MANY_ATTEMPTS") {
        const minutes = Math.ceil((failure.details?.retryAfter || 600) / 60);
        setError(
          `Too many incorrect attempts. Try again in about ${minutes} minute${
            minutes === 1 ? "" : "s"
          }.`
        );
      } else {
        console.error("unlock failed", failure);
        setError(
          "Could not reach the server. Check your connection and try again."
        );
      }
    }
  };

  return (
    <div className="unlock-page">
      <header className="unlock-header">
        <Brand />
      </header>
      <main className="unlock-main">
        <form
          className={`unlock-card ${creating ? "is-create" : "is-join"}`}
          onSubmit={submit}
          noValidate
          aria-labelledby={`${formId}-title`}
        >
          <span className="unlock-icon" aria-hidden="true">
            <IonIcon icon={creating ? sparklesOutline : lockClosedOutline} />
          </span>
          <span className="unlock-eyebrow">
            {creating ? "New session" : "Password protected"}
          </span>
          <h1 id={`${formId}-title`}>
            {creating ? "Set a session password" : "Enter the password"}
          </h1>
          <SessionChip sessionId={sessionId} />
          <p className="unlock-description">
            {creating
              ? "Every device that opens this session needs this password. It can't be changed or recovered, so keep it somewhere safe."
              : "This session is end-to-end encrypted. The password decrypts messages and files in your browser; the server never receives it."}
          </p>

          {notice && (
            <p className="unlock-notice" role="status">
              <IonIcon icon={informationCircleOutline} aria-hidden="true" />
              {notice}
            </p>
          )}

          {/* Lets password managers associate the password with this session. */}
          <input
            className="visually-hidden"
            type="text"
            name="username"
            autoComplete="username"
            value={sessionId}
            readOnly
            tabIndex={-1}
            aria-hidden="true"
          />

          <PasswordField
            id={`${formId}-password`}
            label={creating ? "Password" : "Session password"}
            value={password}
            onChange={(value) => {
              setPassword(value);
              setError("");
            }}
            visible={visible}
            onToggle={() => setVisible((current) => !current)}
            autoComplete={creating ? "new-password" : "current-password"}
            inputRef={passwordRef}
            invalid={Boolean(error)}
            describedBy={error ? errorId : undefined}
          />

          {creating && (
            <>
              <div className="unlock-strength" data-score={strength.score}>
                <span className="unlock-strength-bars" aria-hidden="true">
                  <span />
                  <span />
                  <span />
                  <span />
                </span>
                <span>{strength.label || "Long and unique is best"}</span>
                <button type="button" onClick={suggest}>
                  <IonIcon icon={refreshOutline} aria-hidden="true" />
                  Suggest one
                </button>
              </div>
              <PasswordField
                id={`${formId}-confirm`}
                label="Confirm password"
                value={confirmation}
                onChange={(value) => {
                  setConfirmation(value);
                  setError("");
                }}
                visible={visible}
                autoComplete="new-password"
                invalid={Boolean(error) && password !== confirmation}
              />
            </>
          )}

          {error && (
            <p id={errorId} className="unlock-error" role="alert">
              <IonIcon icon={alertCircleOutline} aria-hidden="true" />
              {error}
            </p>
          )}

          <label className="unlock-remember">
            <input
              type="checkbox"
              checked={remember}
              onChange={(event) => setRemember(event.target.checked)}
            />
            <span>
              <strong>Remember on this device</strong>
              Saves an unlock key for this session in this browser. Turn off on
              shared computers.
            </span>
          </label>

          <button
            type="submit"
            className="button is-primary unlock-submit"
            disabled={busy}
            aria-busy={busy}
          >
            {busy ? (
              <>
                <span className="spinner" aria-hidden="true" />
                {creating ? "Creating encryption keys…" : "Unlocking…"}
              </>
            ) : (
              <>
                <IonIcon
                  icon={creating ? sparklesOutline : lockClosedOutline}
                  aria-hidden="true"
                />
                {creating ? "Create session" : "Unlock session"}
              </>
            )}
          </button>

          <Link className="unlock-back" to="/">
            <IonIcon icon={arrowBackOutline} aria-hidden="true" />
            Back to home
          </Link>
        </form>
      </main>
    </div>
  );
}

// A link to a session that doesn't exist. The server keeps nothing about
// deleted sessions, so this can't tell a deleted session from a new or
// mistyped link, and says so.
export function MissingSessionScreen({ sessionId, onSetUp }) {
  const navigate = useNavigate();
  const [emptyFor, setEmptyFor] = useState(null);
  useEffect(() => {
    let cancelled = false;
    ApiClient.getConfig()
      .then((config) => {
        if (!cancelled) {
          setEmptyFor(formatDuration(config.retention.emptySessionTtl));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div className="unlock-page">
      <header className="unlock-header">
        <Brand />
      </header>
      <main className="unlock-main">
        <div className="unlock-card is-status is-missing" role="alert">
          <span className="unlock-icon is-muted" aria-hidden="true">
            <IonIcon icon={helpCircleOutline} />
          </span>
          <span className="unlock-eyebrow">Not found</span>
          <h1>This session doesn’t exist</h1>
          <SessionChip sessionId={sessionId} />
          <p className="unlock-description">
            If someone sent you this link, the session may have been deleted:
            sessions with no messages are deleted after{" "}
            {emptyFor || "a few days"} without visits, and nothing about them is
            kept. Ask the sender for a new link, or start a session here.
          </p>
          <button
            type="button"
            className="button is-primary unlock-submit"
            onClick={() =>
              navigate(`/s/${encodeURIComponent(createSessionId())}`, {
                state: { newSession: true },
              })
            }
          >
            <IonIcon icon={addOutline} aria-hidden="true" />
            Start a new session
          </button>
          <button
            type="button"
            className="button unlock-secondary"
            onClick={onSetUp}
          >
            <IonIcon icon={keyOutline} aria-hidden="true" />
            Set a password for this link
          </button>
          <Link className="unlock-back" to="/">
            <IonIcon icon={arrowBackOutline} aria-hidden="true" />
            Back to home
          </Link>
        </div>
      </main>
    </div>
  );
}

export function SessionStatusScreen({ sessionId, status, error, onRetry }) {
  const content =
    status === "invalid"
      ? {
          icon: warningOutline,
          title: "This isn't a valid session link",
          description:
            "Session IDs have up to 128 characters, without spaces, slashes, or colons. Check the link you were given.",
        }
      : status === "unsupported"
      ? {
          icon: warningOutline,
          title: "Encryption isn't available here",
          description:
            "This browser can only encrypt on secure pages. Open Transfer over HTTPS, or on localhost during development.",
        }
      : status === "error"
      ? {
          icon: alertCircleOutline,
          title:
            error?.code === "TOO_MANY_ATTEMPTS"
              ? "Too many attempts"
              : "Couldn't open this session",
          description:
            error?.code === "TOO_MANY_ATTEMPTS"
              ? "Too many incorrect passwords were tried from this network. Wait a few minutes, then try again."
              : "The server couldn't be reached. Check your connection and try again.",
          retry: true,
        }
      : null;

  return (
    <div className="unlock-page">
      <header className="unlock-header">
        <Brand />
      </header>
      <main className="unlock-main">
        {content ? (
          <div className="unlock-card is-status" role="alert">
            <span className="unlock-icon is-warning" aria-hidden="true">
              <IonIcon icon={content.icon} />
            </span>
            <h1>{content.title}</h1>
            <SessionChip sessionId={sessionId} />
            <p className="unlock-description">{content.description}</p>
            {content.retry && (
              <button
                type="button"
                className="button is-primary unlock-submit"
                onClick={onRetry}
              >
                <IonIcon icon={refreshOutline} aria-hidden="true" />
                Try again
              </button>
            )}
            <Link className="unlock-back" to="/">
              <IonIcon icon={arrowBackOutline} aria-hidden="true" />
              Back to home
            </Link>
          </div>
        ) : (
          <div className="unlock-checking" role="status">
            <span className="spinner" aria-hidden="true" />
            Opening session…
          </div>
        )}
      </main>
    </div>
  );
}
