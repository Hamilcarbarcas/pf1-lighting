# Changelog

<!--
  Release process: before tagging v<x.y.z>, rename the "Unreleased" heading
  below to "## [<x.y.z>] - <YYYY-MM-DD>". The release workflow extracts the
  section whose heading matches the pushed tag and uses it as the GitHub
  release body. If no matching section exists, the release fails.
-->

## [Unreleased]

### Added
- Light sources on the Inventory tab have a flame that lights them or puts them out, and a tag with the fuel left when lit or partly used.
- The Light section of an item shows the fuel left in it, which a GM can change.
- Drop a single light on the map, attach it to another bearer or return it without restarting its timer. Light Effects shows its owner, location, status and remaining fuel.

### Changed
- Torches and candles use the selected stack. Lanterns can still use oil from separate stacks.
- Lanterns and lamps use up a flask of oil when lit instead of when it burns out, and keep what is left inside them. A part-full one can be lit with no oil in the pack, and keeps burning when handed to someone else.
- The token HUD's light list shows the fuel left in a lantern or a partly burned torch as a bar under its icon.

### Fixed
- Daylight restores the prevailing light when no other light spell penetrates magical darkness.
- Overlapping darkness spells use the highest spell level to block light and the darkest individual reduction to determine brightness.
- Swapping lights, clearing one from the Light Effects window, or deleting its token no longer loses track of partly used fuel.

## [0.3.2] - 2026-12-31

### Added
- API support for "pit" type regions (allows regions to be defined as sunken for lighting calculations).

### Changed
- Requires pf1e v12.2.
- Performance improvement: prevents rebuilds of soft shadow edges of lights that haven't changed.

### Fixed
- Compatibility for pf1e v12.2 fix of special senses.
- When darkvision ends, the token's sight range shrinks back right away.
- API: asking for the light level right after creating a light source includes the new light in calculations.
- Dim light sources were counting a step brighter than they should at their center.
- With low-light vision, ground that a darkness leaves at Dim no longer reads as Normal in the light readout and to other modules.
- Changing an item's light settings could reset the scroll position.
- A light's bright area could stay behind when the light moved or changed elevation in an enclosed space.

## [0.3.1] - 2026-12-23

### Changed
- Loads faster: the console diagnostics and benchmarks are fetched only when a GM first calls one.

### Fixed
- The light badge on tokens showed an empty box instead of its flame or moon on Foundry v14.
- Where a wall's umbra meets a darkness or the end of sight, its edge is now as sharp as it is on ground in plain view, instead of fading over half a square.
- With PF1 Cover and Sight installed, a light on a token follows changes to that token's Token Height right away.

## [0.3.0] - 2026-12-20

### Added
- **Pathfinder v12 Support.** Mod now requires Foundry v14 and pf1e v12.0 to function.
- **Light badge on tokens.** A token with a light effect on it shows a small flame on its right
  edge, in the light's color, or a violet moon for darkness. Each user can turn it off with **Show
  light badge on tokens**.
- **A light button on the tile HUD** (GM): pick a preset and the tile gives that light until it is put
  out. It moves, rotates, copies, and is deleted with the tile, and a hidden tile gives none. A **Light**
  tab on the tile's configuration sets a preset or a custom light, offered first in the list as
  *As configured*.
- **A lit item keeps burning when it changes hands.** A torch or lantern lit from the token HUD
  follows its item when the item is given away, dropped on the map, or looted from a pile (Item
  Piles), with the burn clock carried over.
- **Custom lights on items and buffs**: the Light section of an item's Advanced tab offers **Custom**
  beside the presets, and an edit button that opens the light configuration window for that item alone,
  filled in from the selected preset.
- **Skylights.** A new **Openings** checkbox on the *Restrict Global Illumination* region behavior
  lets light spill across that region's own outlines wherever no wall is present. Add a hole to a
  region and the ambient lighting spreads into the region, following the normal light spill rules. 
  Off by default on every region, and walls still block light as normal when enabled.
- **Light Level target for Roll Bonuses**: with Roll Bonuses installed, a bonus can apply only while
  the actor's token, its target, or both are at, above, or below a chosen light level. Useful for 
  effects such as light sensitivity.
- **API updates.** New ways for other modules to shape what an observer sees (withheld, obstructed,
  revealed, unexplored, and attenuated regions), who could see a token along a path, light-item and
  scene light level helpers, a held light-level readout, and majority sampling as the new default.
  See [API.md](https://github.com/Hamilcarbarcas/pf1-lighting/blob/main/API.md).

### Changed
- **A token's light level is now sampled.** The readout, the light-level target, and the API now read
  the highest level reached by more than half of a token's sample points: its center and four points
  halfway to its corners, or for a token larger than one square, the center of each square plus the
  token's center. Light level used to be determined as the brightest sampled point.
- **A hidden token's light effects are disabled** while it is hidden. This only affects hidden tokens,
  not invisible ones.
- **Overlapping lights no longer stack their color.** Where two lights overlapped, their tints added
  together, making the overlap look brighter than either light. The strongest tint now wins. Lights
  of different colors still mix where they overlap, but less strongly than before.
- **Show light level** is saved per user instead of per browser, so a player's choice follows them to
  any device. A choice saved under the old per-browser setting is not carried over and starts from
  the default (off).
- The **Emits Light** section is hidden on items that don't currently emit light. Tick it under 
  **Optional Sections** on the Advanced tab to show it.
- **Selecting several tokens as GM now shows full GM vision by default** to avoid lag from rendering
  multiple simultaneous token visions. The new **GM vision with several tokens selected** setting 
  can follow the first selected token or combine them all as before.
- **Moving tokens update their vision and light every 50 ms instead of every frame**, while the token
  itself still moves at full frame rate. The new **Vision update interval while moving** setting changes
  this; 0 restores the old behavior, rendering light every frame. This boosts performance, limiting
  the frequency with which the scene needs to render new lighting. This may cause some minor latency
  in certain visuals, such as door icons and token visibility, while a token is in motion.

### Fixed
- **A light's color follows its brightness.** With color intensity up, a light's color could show where
  its light had already faded: a hard rim or a glow along a darkness, and full color in a narrow lit
  gap the light barely reached. Color now fades with the light under it, including at a darkness
  source's edge.
- **Visual Improvements.** cleaned up a lot of visual artifacts involving lights with color intensity
  and interactions between light/darkness sources and wall edges. Softened a lot of light transition
  lines for a cleaner look.
- **Supernatural darkness fades at its edge.** Its violet used to end in a hard line wherever it met 
  lit or open ground. It now fades out just inside its edge.
- **Tokens with darkvision no longer lose light color after a reload.** A token could keep Foundry's
  full desaturation until something updated it, so its view stayed grey even in lit areas.
- **Low-light vision no longer enlarges lights when no one is looking through a token.** On a scene
  with token vision off, or for a GM with observer view off, selecting a token with low-light vision
  still doubled every light radius on the scene.
- **A scene with no tokens on it stopped updating.** Changing global illumination, the darkness
  level or the ambient colors left the picture as it was until a token was placed. The module now
  listens for the scene's own ambience changing rather than relying on a signal that only travels
  through tokens.
- **Deleting the last token left its point of view on screen.** The lighting stayed as that token had
  seen it, and nothing shifted it until another token was placed or the scene was reloaded. Deleting
  a token now redraws, which it never did – a token being removed is the one change that cannot
  announce itself the way every other token change does.
- **Light spill stays inside its room.** A door or window standing slightly outside its room's region
  or ending exactly on a wall corner could start the spill outside the room. Light spilled out of the
  interior space instead of in, drawing rings of light around the opening.
- **Light spill stayed bright after the scene was darkened.** Turning the scene down from Bright
  could leave windows spilling Bright light until the scene was set to Dark or the region was toggled. 
- **Dark areas no longer get explored on scenes with global illumination.** Ground the module shows
  as dark, such as inside a darkness or a room cut off from global illumination, was recorded in fog
  of war whenever a token had line of sight to it, even though nothing there could be seen. Only
  lit ground, and ground within a token's darkvision, is marked as explored now.
- **A light put out by darkness no longer explores fog.** A torch carried into a *darkness*, or a
  light entirely covered by magical darkness, went dark on screen but still recorded its whole
  radius as explored for anyone with line of sight to it. It now reveals nothing while it is out.
- **Deselecting a token with low-light vision no longer explores extra fog.** With vision sharing
  on, releasing a token that has low-light vision briefly showed every shared token's view with
  lights at low-light size, and fog recorded it. Lights now resize before the view changes.
- **A token's preview no longer explores fog through magical darkness.** With drag vision on, the
  ground seen from a drag's destination past a magical darkness stayed explored after the drag was
  canceled, even though the token never went there. The same applied to a blinded token. Their
  view now shows without being recorded.
- **Performance Improvements.** Light rendering is now more selective, avoiding re-processing lights
  that had no functional changes, as well as avoiding duplicate rendering of a single light in one pass.
- **Module settings take effect on the first change.** Changing a setting from the console or a
  macro sometimes applied the previous value, so a switch could take two presses to change anything.
- **Adding or changing an entry in a sheet section no longer jumps the sheet back to the top of
  the tab.**

## [0.2.0] - 2026-09-09

### Added
- **Sightless**, a checkbox on the actor's Senses window that removes all sight-based sense — normal 
  sight, darkvision, low-light vision, see in darkness, true seeing, and see invisibility.
- **Light effects** — a light that travels with the token it is attached to, without touching that 
  object's own light configuration.
- **A light button on the token HUD.** Click to put a light out, right-click to swap it. The picker
  lists that actor's light sources with their remaining fuel; a GM also gets *Any light source…*,
  which offers every preset and ignores inventory.
- **Fuel, in game time**, with partial use carried across. The new **Fuel use** setting decides
  whether fuel is removed, only announced, both, or ignored.
- **A light section on the item sheet's Advanced tab**, describing what an item gives off and what it
  burns. On a **buff** it means *while this is active, its actor glows*, so *light*, *daylight* and
  *darkness* are ordinary buffs with no scripting.
- **Edit Light Sources**, a settings window listing which items give off light and what they burn —
  where a renamed lantern, a house-ruled burn time or another language goes in.
- **A light-effect list on the lighting controls**, showing everything lit on the scene, with
  click-to-pan, a per-entry *put it out*, and **Clear orphans**. That housekeeping also runs on world
  load and scene change, across every scene.
- Lighting presets now carry an **appearance** — color, strength, falloff and animation — editable in
  *Edit Presets*.

### Changed
- **Fuel is now ignored by default, and every light burns indefinitely.**
- **Light Sources now sits above Lighting Presets** in the module settings.
- **Low-light vision now reads ambient dim light as normal light**, per *"characters with low-light
  vision can see outdoors on a moonlit night as well as they can during the day."* Only the ambient
  level is lifted.
- **Edit Presets now opens Foundry's own light configuration sheet**, so a preset can hold any
  setting a placed light can — angle, coloration technique, luminosity, shadows — instead of only the
  fields the old form reproduced. Position fields are hidden.
- **Applying a preset now sets a light's color and animation** as well as its radii and levels.
  Already-placed lights are untouched until a preset is re-applied to them.

### Fixed
- **The light level tooltip no longer sticks on a token's name and level.** Deselecting a token while
  hovering it ended the hover without Foundry announcing it. The tooltip now reads Foundry's own
  hover state, and switching it off and on re-reads what is under the pointer.
- **Blindsight no longer replaces a creature's ordinary vision.** Blindsight is now additive; ground 
  made out by blindsight alone still reads gray, but ground seen by other means maintains color vision.
- **A low-light multiplier below 1 no longer puts out every light on the scene.** Low-light vision
  can now only ever extend a light.
- **A darkness across a lit room stays visible to a blindsighted creature.** Darkness drawn as
  ordinary floor was being applied to every darkness on the scene rather than to those within
  blindsight range.
- **Light spill now comes through proximity windows.** A wall set to *Proximity* or *Reverse
  proximity* for light is now an opening for spill.
- The light level tooltip no longer reports the level of ground the viewer cannot see. Area behind a
  wall now reads *Dark*, explained as "out of sight behind a wall".

## [0.1.2] - 2026-08-29

### Fixed
- Low-light vision no longer widens the area in which a *daylight*-style light cancels a
  darkness. Cancellation now uses the light's configured radius directly.
- A light **inside** a darkness/*daylight* cancellation overlap is no longer incorrectly suppressed.
- The cancelled segment of *daylight* no longer adds its step increase to another light's in the overlap.
- Removed the "ready — vertical slice" console error printed on startup.

## [0.1.1] - 2026-08-29

### Added
- Beta release.