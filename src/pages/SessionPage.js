import React, { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useParams } from "react-router-dom";

import UnlockScreen, {
  MissingSessionScreen,
  SessionStatusScreen,
} from "../components/UnlockScreen.js";
import { hasWebCrypto } from "../crypto/keys.js";
import { isValidSessionId } from "../shared/protocol.js";
import {
  lookUpSession,
  unlockWithStoredKey,
} from "../services/sessionAccess.js";
import { forgetSessionKey } from "../utils/keyStore.js";
import { toast } from "../utils/feedback.js";
import Session from "./Session.js";

const RESET_NOTICE =
  "This session was reset with a different password, so this device forgot it. Enter the new password to continue.";
const RESTORED_NOTICE =
  "This session had been deleted for sitting empty. This device remembered it, so it’s set up again with the same password.";

// Decides what a session URL shows: the unlock screen, the open session, or
// an error. Keys stay in memory here and in the browser key store only.
export default function SessionPage() {
  const { id: sessionId } = useParams();
  // Set when this browser just chose the ID to start a new session.
  const startingNew = Boolean(useLocation().state?.newSession);
  const [state, setState] = useState({ status: "checking" });
  const [attempt, setAttempt] = useState(0);
  const noticeRef = useRef(null);

  useEffect(() => {
    let cancelled = false;
    const update = (next) => !cancelled && setState(next);
    setState({ status: "checking" });

    (async () => {
      if (!isValidSessionId(sessionId)) {
        update({ status: "invalid" });
        return;
      }
      if (!hasWebCrypto()) {
        update({ status: "unsupported" });
        return;
      }
      try {
        const lookup = await lookUpSession(sessionId);
        // The server keeps nothing about deleted sessions. A browser that
        // remembers this one knows it existed, and sets it up again with the
        // same key so the shared password keeps working.
        const stored = await unlockWithStoredKey(sessionId, lookup);
        if (stored?.vault) {
          update({ status: "open", vault: stored.vault });
          if (stored.restored) toast(RESTORED_NOTICE, { duration: 9000 });
        } else if (!lookup.room.exists && !startingNew) {
          // A link to a session that doesn't exist: new, mistyped, or deleted.
          update({ status: "missing", lookup });
        } else {
          update({
            status: "locked",
            lookup,
            notice: stored?.reset ? RESET_NOTICE : noticeRef.current,
          });
        }
        noticeRef.current = null;
      } catch (error) {
        update({ status: "error", error });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sessionId, attempt, startingNew]);

  const retry = useCallback(() => setAttempt((value) => value + 1), []);

  const lock = useCallback(() => {
    forgetSessionKey(sessionId);
    toast("Session locked. This device no longer remembers the password.", {
      tone: "success",
    });
    retry();
  }, [retry, sessionId]);

  const accessLost = useCallback(
    (code) => {
      if (code === "INCORRECT_PASSWORD") {
        forgetSessionKey(sessionId);
        noticeRef.current = RESET_NOTICE;
      }
      retry();
    },
    [retry, sessionId]
  );

  if (state.status === "open") {
    return (
      <Session
        key={state.vault.token}
        vault={state.vault}
        onLock={lock}
        onAccessLost={accessLost}
      />
    );
  }
  if (state.status === "missing") {
    return (
      <MissingSessionScreen
        sessionId={sessionId}
        onSetUp={() => setState({ status: "locked", lookup: state.lookup })}
      />
    );
  }
  if (state.status === "locked") {
    return (
      <UnlockScreen
        sessionId={sessionId}
        lookup={state.lookup}
        notice={state.notice}
        onUnlocked={({ vault }) => setState({ status: "open", vault })}
      />
    );
  }
  return (
    <SessionStatusScreen
      sessionId={sessionId}
      status={state.status}
      error={state.error}
      onRetry={retry}
    />
  );
}
