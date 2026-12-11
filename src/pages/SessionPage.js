import React, { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "react-router-dom";

import UnlockScreen, {
  SessionStatusScreen,
} from "../components/UnlockScreen.js";
import { hasWebCrypto } from "../crypto/keys.js";
import {
  lookUpSession,
  unlockWithStoredKey,
} from "../services/sessionAccess.js";
import { forgetSessionKey } from "../utils/keyStore.js";
import { toast } from "../utils/feedback.js";
import Session from "./Session.js";

// Decides what a session URL shows: the unlock screen, the open session, or
// an error. Keys stay in memory here and in the browser key store only.
export default function SessionPage() {
  const { id: sessionId } = useParams();
  const [state, setState] = useState({ status: "checking" });
  const [attempt, setAttempt] = useState(0);
  const noticeRef = useRef(null);

  useEffect(() => {
    let cancelled = false;
    const update = (next) => !cancelled && setState(next);
    setState({ status: "checking" });

    (async () => {
      if (!hasWebCrypto()) {
        update({ status: "unsupported" });
        return;
      }
      try {
        const lookup = await lookUpSession(sessionId);
        const stored = await unlockWithStoredKey(sessionId, lookup);
        if (stored) {
          update({ status: "open", vault: stored.vault });
        } else {
          update({ status: "locked", lookup, notice: noticeRef.current });
        }
        noticeRef.current = null;
      } catch (error) {
        update({ status: "error", error });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sessionId, attempt]);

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
        noticeRef.current =
          "This session was reset with a different password. Enter the new password to continue.";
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
