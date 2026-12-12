/* Lucian UX/UI Prompt #044 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#044 */
import { useId, useState, type ReactNode } from "react";
import "./PtDisclosure044.css";

/** One FAQ-accordion row (Lucian #044): the plus lies down into a minus, the panel lifts and the body unfolds smoothly (grid-rows 0fr -> 1fr). */
export function PtDisclosure044({ title, children, defaultOpen = false }: { title: string; children: ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const uid = useId();
  const qId = `${uid}-q`;
  const aId = `${uid}-a`;
  return (
    <div className={`lx-acc${open ? " open" : ""}`}>
      <button id={qId} className="lx-acc-q" type="button" aria-expanded={open} aria-controls={aId} onClick={() => setOpen(o => !o)}>
        <span className="lx-acc-t">{title}</span>
        <span className="lx-acc-pm" aria-hidden="true" />
      </button>
      <div id={aId} className="lx-acc-body" role="region" aria-labelledby={qId}>
        <div>
          <div className="lx-acc-a">{children}</div>
        </div>
      </div>
    </div>
  );
}
