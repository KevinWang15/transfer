import React, { useEffect, useId, useRef, useState } from "react";
import { IonIcon } from "@ionic/react";
import { ellipsisHorizontal } from "ionicons/icons/index.js";

import "./MenuButton.scss";

// A "more" button with a small menu of actions. Closes on Escape, on a
// click outside, or after choosing an item; arrow keys move between items.
export default function MenuButton({ label = "More options", items }) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const rootRef = useRef(null);
  const buttonRef = useRef(null);
  const itemRefs = useRef([]);

  useEffect(() => {
    if (!open) return undefined;
    itemRefs.current[0]?.focus();
    const outside = (event) => {
      if (!rootRef.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  const onKeyDown = (event) => {
    const focused = itemRefs.current.indexOf(document.activeElement);
    if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
      buttonRef.current?.focus();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      const next = (focused + step + items.length) % items.length;
      itemRefs.current[next]?.focus();
    }
  };

  return (
    <div className="menu-button" ref={rootRef} onKeyDown={onKeyDown}>
      <button
        ref={buttonRef}
        type="button"
        className="button is-small menu-button-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={label}
        title={label}
        onClick={() => setOpen((current) => !current)}
      >
        <IonIcon icon={ellipsisHorizontal} aria-hidden="true" />
      </button>
      {open && (
        <div className="menu-button-menu" role="menu" id={menuId}>
          {items.map((item, index) => (
            <button
              key={item.label}
              ref={(element) => (itemRefs.current[index] = element)}
              type="button"
              role="menuitem"
              aria-label={item.ariaLabel}
              onClick={() => {
                setOpen(false);
                item.onSelect();
              }}
            >
              <IonIcon icon={item.icon} aria-hidden="true" />
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
