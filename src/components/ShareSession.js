import React, { useEffect, useState } from "react";
import QRCode from "qrcode";
import { IonIcon } from "@ionic/react";
import { copyOutline, keyOutline, linkOutline } from "ionicons/icons/index.js";

import { copyText } from "../utils/clipboard.js";
import { sessionUrl } from "../utils/sessionLinks.js";
import { toast } from "../utils/feedback.js";
import "./ShareSession.scss";

export default function ShareSession({ sessionId }) {
  const url = sessionUrl(sessionId);
  const [qrCode, setQrCode] = useState(null);

  useEffect(() => {
    let cancelled = false;
    QRCode.toDataURL(url, { width: 560, margin: 1, errorCorrectionLevel: "M" })
      .then((dataUrl) => !cancelled && setQrCode(dataUrl))
      .catch(() => !cancelled && setQrCode(""));
    return () => {
      cancelled = true;
    };
  }, [url]);

  const copy = async (value, label) => {
    try {
      await copyText(value);
      toast(`${label} copied.`, { tone: "success" });
    } catch {
      toast(`Could not copy the ${label.toLowerCase()}.`, { tone: "error" });
    }
  };

  return (
    <div className="share-session">
      <div className="share-qr">
        {qrCode ? (
          <img src={qrCode} alt="QR code for this session's link" />
        ) : (
          <span className="share-qr-placeholder">
            {qrCode === "" ? (
              "QR code unavailable"
            ) : (
              <span className="spinner" />
            )}
          </span>
        )}
      </div>
      <p className="share-caption">Scan with the other device's camera.</p>

      <div className="share-link">
        <IonIcon icon={linkOutline} aria-hidden="true" />
        <code title={url}>{url}</code>
        <button
          type="button"
          className="button is-small"
          onClick={() => copy(url, "Session link")}
        >
          <IonIcon icon={copyOutline} aria-hidden="true" />
          Copy
        </button>
      </div>

      <p className="share-password-note">
        <IonIcon icon={keyOutline} aria-hidden="true" />
        <span>
          <strong>The link alone won't open the session.</strong>
          Share the password separately, such as in person or through a
          different app.
        </span>
      </p>
    </div>
  );
}
