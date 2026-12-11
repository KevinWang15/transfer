import React from "react";
import { Link } from "react-router-dom";

// The Transfer mark: two-way transfer arrows inside a shield, for
// end-to-end encryption. Same artwork as public/favicon.svg.
export function LogoMark() {
  return (
    <svg viewBox="0 0 64 64" aria-hidden="true" focusable="false">
      <rect
        x="2.75"
        y="2.75"
        width="58.5"
        height="58.5"
        rx="13.25"
        fill="#0b0b0b"
        stroke="#d7ff45"
        strokeOpacity="0.55"
        strokeWidth="1.5"
      />
      <path
        d="M32 9.5l19 6.5v13.5c0 12.2-8.2 20.6-19 25.5-10.8-4.9-19-13.3-19-25.5V16z"
        fill="#d7ff45"
      />
      <path
        d="M22 26.5h19M36.5 22l4.5 4.5-4.5 4.5M42 37.5H23M27.5 33L23 37.5l4.5 4.5"
        fill="none"
        stroke="#050505"
        strokeWidth="4.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export default function Brand({ className = "" }) {
  return (
    <Link className={`brand ${className}`} to="/" aria-label="Transfer home">
      <span className="brand-mark">
        <LogoMark />
      </span>
      <span className="brand-name">Transfer</span>
    </Link>
  );
}
