import React, { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { IonIcon } from "@ionic/react";
import {
  arrowForwardOutline,
  checkmarkCircle,
  closeOutline,
  enterOutline,
  filmOutline,
  flashOutline,
  imageOutline,
  keyOutline,
  laptopOutline,
  lockClosedOutline,
  phonePortraitOutline,
  shieldCheckmarkOutline,
  timeOutline,
} from "ionicons/icons/index.js";

import Brand from "../components/Brand.js";
import { createSessionId } from "../crypto/keys.js";
import { showDialog, toast } from "../utils/feedback.js";
import { forgetSessionKey, listRememberedSessions } from "../utils/keyStore.js";
import { parseSessionReference } from "../utils/sessionLinks.js";
import "./HomePage.scss";

function relativeTime(timestamp) {
  if (!timestamp) return "";
  const minutes = Math.round((Date.now() - timestamp) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
  }).format(new Date(timestamp));
}

export default function HomePage() {
  const navigate = useNavigate();
  const [recent, setRecent] = useState(() => listRememberedSessions());

  const open = (sessionId, state) =>
    navigate(`/s/${encodeURIComponent(sessionId)}`, { state });

  const joinSession = async () => {
    const result = await showDialog({
      icon: enterOutline,
      eyebrow: "Join",
      title: "Open a session",
      description:
        "Paste the session link or ID you were given. You'll enter the password next. If no session has this ID yet, you can create one with it.",
      input: {
        label: "Session link or ID",
        placeholder: "e.g. 7hq2m-x9kfa-p3wde-c8rtn",
        maxLength: 2048,
      },
      validate: (value) =>
        parseSessionReference(value)
          ? undefined
          : "Enter a session link, or an ID of up to 128 characters without spaces, slashes, or colons.",
      showCancel: true,
      confirmLabel: "Continue",
    });
    if (result.isConfirmed) open(parseSessionReference(result.value));
  };

  const forget = (sessionId) => {
    forgetSessionKey(sessionId);
    setRecent(listRememberedSessions());
    toast("This device no longer remembers that session.", {
      tone: "success",
    });
  };

  return (
    <div className="homepage">
      <header className="home-nav">
        <Brand />
        <span className="home-security-pill">
          <IonIcon icon={lockClosedOutline} aria-hidden="true" />
          End-to-end encrypted
        </span>
      </header>

      <main className="home-main">
        <section className="home-hero">
          <div className="home-eyebrow">Password-protected sessions</div>
          <h1>
            Move files between devices.
            <span>Only you hold the key.</span>
          </h1>
          <p className="home-lede">
            Send files, photos, and notes from one device to another. Set a
            password, open the link on your other device, and you’re done.
            Everything is encrypted before it leaves your browser.
          </p>

          <div className="home-actions">
            <button
              type="button"
              className="button is-primary home-cta"
              onClick={() => open(createSessionId(), { newSession: true })}
            >
              Start sending
              <IonIcon icon={arrowForwardOutline} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="button home-cta"
              onClick={joinSession}
            >
              <IonIcon icon={enterOutline} aria-hidden="true" />
              Join with a link
            </button>
          </div>

          <p className="home-action-note">
            <IonIcon icon={keyOutline} aria-hidden="true" />
            No account needed. Your password never leaves this browser.
          </p>

          {recent.length > 0 && (
            <section className="home-recent" aria-labelledby="recent-title">
              <h2 id="recent-title">On this device</h2>
              <ul>
                {recent.slice(0, 5).map(({ sessionId, lastOpenedAt }) => (
                  <li key={sessionId}>
                    <Link to={`/s/${encodeURIComponent(sessionId)}`}>
                      <IonIcon icon={lockClosedOutline} aria-hidden="true" />
                      <span className="home-recent-id">{sessionId}</span>
                      <span className="home-recent-time">
                        {relativeTime(lastOpenedAt)}
                      </span>
                    </Link>
                    <button
                      type="button"
                      onClick={() => forget(sessionId)}
                      aria-label={`Forget session ${sessionId} on this device`}
                      title="Forget on this device"
                    >
                      <IonIcon icon={closeOutline} aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </section>

        <aside className="home-visual" aria-hidden="true">
          <div className="visual-window">
            <div className="visual-bar">
              <span className="visual-devices">
                <IonIcon icon={phonePortraitOutline} />
                Phone
                <IonIcon icon={arrowForwardOutline} className="visual-arrow" />
                <IonIcon icon={laptopOutline} />
                Laptop
              </span>
              <span className="visual-lock">
                <IonIcon icon={lockClosedOutline} /> Encrypted
              </span>
            </div>
            <div className="visual-body">
              <span className="visual-sender">From your phone · 10:24</span>
              <p className="visual-bubble">Here are the photos from Saturday</p>
              <div className="visual-file">
                <span className="visual-file-icon">
                  <IonIcon icon={imageOutline} />
                </span>
                <span className="visual-file-copy">
                  <strong>beach-day.jpg</strong>
                  <span>4.2 MB</span>
                </span>
                <IonIcon icon={checkmarkCircle} className="visual-done" />
              </div>
              <div className="visual-file">
                <span className="visual-file-icon is-video">
                  <IonIcon icon={filmOutline} />
                </span>
                <span className="visual-file-copy">
                  <strong>family-video.mp4</strong>
                  <span>1.7 GB of 2.4 GB</span>
                  <span className="visual-progress">
                    <span />
                  </span>
                </span>
                <span className="visual-file-percent">72%</span>
              </div>
              <p className="visual-bubble is-own">Got them, thanks!</p>
            </div>
          </div>
        </aside>
      </main>

      <footer className="home-trust">
        <div>
          <IonIcon icon={shieldCheckmarkOutline} aria-hidden="true" />
          <span>
            <strong>Encrypted in your browser</strong>
            The server stores only scrambled data it can’t read
          </span>
        </div>
        <div>
          <IonIcon icon={keyOutline} aria-hidden="true" />
          <span>
            <strong>Password required to join</strong>
            Every device needs the password, even with the link
          </span>
        </div>
        <div>
          <IonIcon icon={flashOutline} aria-hidden="true" />
          <span>
            <strong>Built for large files</strong>
            Parallel, resumable uploads and streamed downloads
          </span>
        </div>
        <div>
          <IonIcon icon={timeOutline} aria-hidden="true" />
          <span>
            <strong>Short-lived by default</strong>
            Items expire automatically after a few days
          </span>
        </div>
      </footer>
    </div>
  );
}
