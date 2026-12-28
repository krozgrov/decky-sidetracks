import { Field } from "@decky/ui";
import { ReactNode, useRef } from "react";
import { Artwork, TwoLine } from "./Artwork";

interface Props {
  artwork?: string;
  title: string;
  subtitle?: string;
  right?: ReactNode;
  onClick: () => void;
  /** The controller moved onto this row. */
  onGamepadFocus?: () => void;
}

/**
 * A controller-friendly row with artwork and two lines of text.
 *
 * Built on Steam's own QAM row (`Field`), which draws its focus highlight inside
 * the row. A bare DialogButton glows past its edges and overlaps its neighbours.
 */
export function ListRow({ artwork, title, subtitle, right, onClick, onGamepadFocus }: Props) {
  // A tap can arrive as both a click and an activate event: act once.
  const last = useRef(0);
  const activate = () => {
    const now = Date.now();
    if (now - last.current < 400) return;
    last.current = now;
    onClick();
  };
  return (
    <Field
      focusable
      highlightOnFocus
      onActivate={activate}
      onClick={activate}
      onGamepadFocus={onGamepadFocus}
      padding="compact"
      bottomSeparator="none"
      verticalAlignment="center"
      childrenContainerWidth="min"
      label={
        <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
          <Artwork src={artwork} size={40} />
          <TwoLine title={title} subtitle={subtitle} />
        </div>
      }
    >
      {right}
    </Field>
  );
}
