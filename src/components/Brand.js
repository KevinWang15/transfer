import React from "react";
import { Link } from "react-router-dom";
import { IonIcon } from "@ionic/react";
import { swapHorizontalOutline } from "ionicons/icons/index.js";

export default function Brand({ className = "" }) {
  return (
    <Link className={`brand ${className}`} to="/" aria-label="Transfer home">
      <span className="brand-mark" aria-hidden="true">
        <IonIcon icon={swapHorizontalOutline} />
      </span>
      <span className="brand-name">Transfer</span>
    </Link>
  );
}
