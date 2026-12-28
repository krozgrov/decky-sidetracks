import { DialogButton, Focusable, PanelSection, PanelSectionRow } from "@decky/ui";
import { ReactNode } from "react";
import { Artwork, TwoLine } from "./Artwork";

export interface ArtworkTile {
  title: string;
  artwork: string;
  onClick: () => void;
}

/** A titled row of artwork that scrolls sideways, used for categories in Music and Podcasts. */
export function ArtworkRow({ title, tiles, large, children }: {
  title: string;
  tiles: ArtworkTile[];
  large?: boolean;
  children?: ReactNode;
}) {
  const size = large ? 108 : 84;
  return (
    <PanelSection title={title}>
      <PanelSectionRow>
        <div onFocus={(event) => event.target.scrollIntoView({ block: "nearest", inline: "nearest" })}>
          <Focusable flow-children="horizontal"
            style={{ display: "flex", gap: 8, overflowX: "auto", padding: "8px 4px" }}>
            {tiles.map((tile, i) => (
              <DialogButton
                key={i}
                aria-label={tile.title}
                style={{ flex: "0 0 auto", minWidth: 0, width: size + 8, height: "auto", padding: 4, lineHeight: 1.3 }}
                onClick={tile.onClick}
              >
                <Artwork src={tile.artwork} size={size} style={{ marginBottom: 5 }} />
                <TwoLine title={tile.title} />
              </DialogButton>
            ))}
          </Focusable>
        </div>
      </PanelSectionRow>
      {children}
    </PanelSection>
  );
}
