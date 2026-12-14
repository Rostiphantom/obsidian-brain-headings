# Brain Headings

An Obsidian plugin that sorts every heading in your vault into a region of a glowing 3D brain.

![Brain Headings showing a revision vault sorted into brain regions](docs/screenshot.jpg)

- **Notes and headings**: each note is a bright hub node. Its headings cluster around it, joined to their parent heading.
- **Regions**: notes are sorted into regions (frontal, parietal, temporal and occipital lobes, cerebellum, limbic system, brainstem) by their top-level folder.
- **Links**: faint lines show the links between notes.
- **Interaction**: hover for details, click to jump to a heading, and search to light up matches.

> **Beta.** This plugin isn't in the Obsidian community directory. Install it with BRAT (below).

## Install with BRAT
1. In Obsidian, install and enable **BRAT** (Obsidian42 - BRAT) from *Settings → Community plugins → Browse*.
2. Open the command palette and run **BRAT: Add a beta plugin for testing**.
3. Paste this repository: `Rostiphantom/obsidian-brain-headings`, then click **Add Plugin**.
4. Enable **Brain Headings** in *Settings → Community plugins*.

BRAT checks for new releases and updates the plugin for you.

## Manual install
1. Download `main.js`, `manifest.json` and `styles.css` from the [latest release](../../releases/latest).
2. Put them in `<your vault>/.obsidian/plugins/brain-headings/`.
3. Reload Obsidian and enable the plugin.

## Using it
- Open the map from the 🧠 ribbon icon, or the command **Brain Headings: Open brain map**.
- **Drag** to rotate, **scroll** to zoom, **double-click** to reset the view.
- **Hover** a node to see its heading, note and region.
- **Click** a node to open the heading; **ctrl/cmd-click** opens it in a new tab.
- **Search box**: highlights matching headings. Press **Enter** to open the first match.
- **Legend chips**: click one to focus a single region.

## Choosing regions
- **By folder**: each top-level folder is assigned a region automatically. Change it in *Settings → Brain Headings*.
- **Vault root**: notes in the root of the vault go to the brainstem by default.
- **A single note**: give it a property to override its folder:
  ```yaml
  ---
  brain_region: cerebellum
  ---
  ```
  Accepted values are `frontal`, `parietal`, `temporal`, `occipital`, `cerebellum`, `limbic` and `stem`. The region names, like "Frontal lobe", work too.

**Other settings:**
- the deepest heading level to show (H3 by default);
- auto-rotate when idle;
- region labels;
- link lines between notes;
- the name of the region property.

## Releasing a new version
1. Bump `version` in `manifest.json`, and add the new version to `versions.json`.
2. Commit, then tag the commit with exactly that version (no `v`) and push the tag:
   ```
   git tag 0.1.1
   git push origin main --tags
   ```
3. The **Release** workflow attaches `main.js`, `manifest.json` and `styles.css` to a new GitHub release, and BRAT picks it up.

## Licence
[MIT](LICENSE)

## Development
The plugin is plain JavaScript (CommonJS) with no build step: edit `main.js` and `styles.css` directly. To try your changes, copy them into a test vault's `.obsidian/plugins/brain-headings/` folder.
