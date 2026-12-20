# Changelog

<!--
  Release process: before tagging v<x.y.z>, rename the "Unreleased" heading
  below to "## [<x.y.z>] - <YYYY-MM-DD>". The release workflow extracts the
  section whose heading matches the pushed tag and uses it as the GitHub
  release body. If no matching section exists, the release fails.
-->

## Unreleased

### Changed (Foundry v14)

- **Foundry v14 and PF1 v12.** This version needs Foundry v14 and Pathfinder 1e v12.0; Foundry v13
  stays on the earlier line.
- **Heights come from PF1 Cover and Sight only.** Wall Height has no v14 version; without PF1 Cover
  and Sight, walls and tokens have no height.
- **Light effects attach to regions** where they attached to measured templates; a template's effect
  carries over with it when Foundry turns it into a region.
- **Scene levels:** lighting is correct within the viewed level. A light effect shines only while its
  token, tile or region is on a level in view, and interior regions on other levels are ignored.
- **PF1's own torch, candle and lantern light effect is removed** from those items as they are added to
  an actor, when this module manages the item, so an equipped torch is not lit while the light button
  says it is out.
- **Light on an item** saves as you change it. Its fields are no longer part of the item sheet's form,
  so editing an unrelated field never writes an empty light onto the item.
- **A moving darkness effect re-sweeps every light** at each step: Foundry v14 dropped the cheaper
  edge-only refresh.
- **The light palette** hides its Darkness Activation range while a selected light uses this module's
  activation tiers, which would overwrite it.
- **Shared fog of war is not supported;** the GM is warned once per session on a scene that uses it.
- PF1's low-light vision no longer re-initializes every light each time a token is selected or released.

### Fixed (Foundry v14)

- **Tremorsense, blindsense and see invisibility detect again.** PF1 v12.0 writes a token's detection
  modes as a list, which Foundry v14 cannot read; they are rewritten keyed by mode.
- **The Senses window keeps Sightless.** Its double save no longer drops the flag.
- **The Light Effects button** sits after the four light-level buttons again, not between Dim and Dark.
- **A colored light no longer draws a hard rim along a darkness.** The light's color now fades out at
  the darkness's edge the way its brightness does, whether the darkness is inside the light or only
  overlaps it.
- **A light's color follows its brightness.** With color intensity up, a light's color could show where
  its light had already faded: a glow round a darkness, and full color in a narrow lit gap the light
  barely reached. Color now fades with the light under it.
- **A colored light's color fades along its wall shadows.** Where a wall cut off a colored light, its
  color ended in a hard line along the edge of the shadow, though its brightness there was already
  soft. The color now fades out over the same distance, including round the end of the wall that
  casts the shadow. The wall itself stays sharp.
- **No more seams at wall ends and corners.** The softening of light levels stopped at walls by
  running across and then down, so around the end of a wall or a corner it left straight lines and
  wedges where one direction was cut off and the other was not. Near walls it now spreads out in
  every direction from each point and stops at the first wall, so it wraps round a wall's end as far
  as that point can see. Away from walls nothing changes.
- **Deeper darkness fades at its edge.** Its violet used to end in a hard line wherever it met lit or
  open ground. It now fades out just inside its edge, staying sharp only along walls and the map edge.
- **The shadow behind a darkness keeps its width when a token stops.** It no longer narrows inside the
  darkness's outline once the token settles; it stays tangent to the darkness, as it was while moving.

### Removed (Foundry v14)

- The Wall Height fallback for heights, and this module's darkness-wall sweep patch (Foundry v14 handles
  darkness walls itself).

### Added
- **Heights from pf1-cover-and-sight**: wall heights and token eye heights are read through
  pf1-cover-and-sight's `api.heights`, so they keep working with Wall Height turned off.
- **Withheld depth in stages**: a depth provider may return several meshes drawn in order, each clearing
  areas first (pf1-cover-and-sight's umbras on raised floors). See API.md, *Withheld regions*.
- **`api.lights.isLit(item)` and `api.lights.isLightItem(item)`**: whether an item is burning now,
  and whether it's an item this module can light. For other modules (astora-mod's improvised
  weapons: a torch only deals fire while lit).
- **A lit item keeps burning when it changes hands.** A torch or lantern lit from the token HUD
  follows its item when the item is given away, dropped on the map, or looted from a pile (Item
  Piles), with the burn clock carried over. Dropping a lit item used to leave its light on the
  bearer; now it goes out there and comes on where the item lands.
- **A light button on the tile HUD** (GM): pick a preset and the tile gives that light until it is put
  out. It moves, rotates, copies, and is deleted with the tile, and a hidden tile gives none. A **Light**
  tab on the tile's configuration sets a preset or a custom light, offered first in the list as
  *As configured*.
- **`api.holdReadout()`** shows the light-level readout until released, for a pick where the light
  matters (astora-mod's shadow teleport); the user's own setting is untouched.
- **`api.attenuated`**: another module can dim what an observer sees by a depth mesh, seen ground
  fading into unseen, with the best-placed observer winning (astora-mod's natural fog). Tokens dim
  with the ground; caps keep chosen areas from dimming past a depth. See API.md, *Attenuated regions*.
- **`perceive` options `lean` and `needTier`** skip the distance, wall test and light sampling a caller
  doesn't need, for asking about many tokens at once (pf1-cover-and-sight's token icons).

### Changed
- **A hidden token's light effects go dark** while it is hidden, as its own light already did. An
  invisible token still gives light.
- **`perceive` agrees with what's drawn.** Its `visible` now uses core's own tolerance for a token (a quarter
  of its smaller side), so a token with only its edge in sight counts as seen, as on the canvas.
- **A token's light level is the level most of it is in.** The readout, the light-level target, and
  the API (`brightnessOf`, `perceive`, `perceivedBy`) now read the highest level reached by more than
  half of a token's sample points: its center and four points halfway to its corners, or for a token
  larger than one square, the center of each square plus its center. The readout used to show the
  brightest point and the light-level target the brightest square. New `"majority"` value of
  `api.SAMPLE`, now the default; `"center"`, `"min"`, and `"max"` still work when asked for.

### Fixed
- **Wall umbras are grey to darkvision.** Unlit ground behind a low wall (pf1-cover-and-sight's umbras)
  showed in full color to a creature with darkvision, beside grey ground. It is now grey like the rest;
  lit ground there keeps its color.
- **Light spill reaches raised tiles.** A tile marked *Solid* (pf1-cover-and-sight) above elevation 0,
  such as a table, stayed dark in a room lit by spill: its walls sealed it off like a tiny room. Spill
  now passes over a Solid tile's sides and lights its top like the floor around it, and a Solid tile
  against a window no longer shuts the window. Only tiles no higher than the opening the light comes
  through (its wall-height top) and the region it spills into (its top elevation) are lit this way, so
  roofs still block spill. Lights and vision still treat the sides as walls.

### Added
- **Who could see a token along its path** (`api.perceivedAlong`, documented in API.md): for each
  observer, which points of a move it could have seen the token at, with the light level and distance
  at each. One vision check per observer covers the whole path.
- **Custom lights on items and buffs**: the Light section of an item's Advanced tab offers **Custom**
  beside the presets, and an edit button that opens the light configuration window for that item alone,
  filled in from the selected preset.
- **Obstructed ground** (`treatment: "obstructed"` on withheld regions, documented in API.md): ground
  that something low hides from an observer, rather than a wall, shows its current light level under
  thinner fog, set by the new **Obstructed ground memory** slider in Visuals, and is never brighter
  than the same ground seen directly. Unexplored ground stays black. A module can also shade that
  ground by depth (`depth`, in API.md), so it fades from ordinary fog to its lightest. It blends into
  the ground in view beside it over the **Obstructed ground edge fade** width (half a square).
- **Light Level target for Roll Bonuses**: with Roll Bonuses installed, a bonus can apply only while
  the actor's token, its target, or both are at, above, or below a chosen light level, for effects
  such as light sensitivity.
- **Other modules can keep part of a view out of fog of war** (`api.unexplored`, documented in API.md):
  the area shows normally but is never recorded as explored.
- **Revealed areas can be raised** (`polygon.elevation`, in API.md): a revealed rooftop is lit only by
  light that reaches its height, so lamps inside a building no longer show through its roof.
- **Other modules can reveal areas to an observer** (`api.revealed`, documented in API.md): the
  opposite of withheld regions. A revealed area shows lit by whatever light reaches it, or within
  darkvision, and is never recorded in fog of war.

### Changed
- **Selecting several tokens as GM now shows full GM vision by default**, which is far faster on large
  scenes. The new **GM vision with several tokens selected** setting can follow the first selected token
  or combine them all instead, as before.
- **Moving tokens update their vision and light every 50 ms instead of every frame**, while the token
  itself still moves at full frame rate. The new **Vision update interval while moving** setting changes
  this; 0 restores the old behavior.
- **While something moves, tokens and door icons check whether they can be seen in turn rather than all at once**, so one
  may appear or vanish a moment late. The rest catch up within a moment of movement stopping, without a pause
  when a token arrives. The same setting at 0 turns this off.
- **Vision and light updates space out on their own when they are slow**, as far as about eight a second, so a busy
  scene keeps its frame rate while a token moves.
- **On busy scenes, cutting a moving token's view runs on a background thread.** The view, the lighting and any
  shadows a module works out in the background change together in one frame, a moment behind the token, rather
  than each at its own pace. A view that is quick to cut doesn't wait, and neither does a token that jumps or stops.

### Fixed
- **Spill stays inside the room.** A door or window standing a little outside its room's region
  (a tent door outside the tent region's outline) spilled light out into the open instead of in,
  drawing rings of light around it and splitting nearby lights into visible pieces.
- **No lines across a light with something inside it.** A darkness, a dark room, or anything else
  wholly inside a light's reach used to cut the light into pieces, and the cut showed as a line on
  a light with a color or an animation. The light is now drawn in one piece with a hole. Where a
  light is still split, every piece keeps its coloration technique, luminosity, saturation,
  contrast, shadows and alpha.
- **No light band along an umbra's far edge.** With *Light shows on obstructed ground* on, the
  shallow end of a wall umbra (pf1-cover-and-sight) drew brighter than the ground beside it, most
  visibly inside a fog region. Obstructed ground is now drawn from its real light like ground in view,
  dimmed by how hidden it is. Also, while any umbra was on screen, fog was drawn too thin at every
  vision edge and inside fog regions.
- **Fog now dims the ground behind a low wall.** Ground that a low wall hides, seen past it, ignored
  attenuated ground (astora-mod's natural fog) and showed through it as a bright patch. The two now
  stack: the fog dims that ground on top of the wall's own fade.
- **Lights no longer disappear for some selected tokens.** With Wall Height active, lights could stop drawing for a viewer whose eye height differed from the light's, so the ground looked unlit while the light level tooltip still read correctly.
- **Tokens with darkvision no longer lose light color after a reload.** A token could keep Foundry's full desaturation until something updated it, so its view stayed grey even in lit areas.
- **Moving a token you are seeing through is faster.** The check for whether the viewer stands in a blinding darkness ran for every point tested on every token. It now runs once per viewer per frame.
- **Moving a light, selecting tokens, and walking with several observers are faster on large scenes.**
  Work for lights and observers that did not change is no longer repeated, and selecting a token no longer
  rebuilds every light unless its low-light vision changes them.
- **Low-light vision no longer enlarges lights when no one is looking through a token.** On a scene
  with token vision off, or for a GM with observer view off, selecting a token with low-light vision
  doubled every light on the scene.
- **A token carrying a light moves more smoothly on large scenes.** Moving one light no longer redoes
  the work for every other light on the scene.
- **Light spill no longer leaks out of a room around its corners.** A window or door ending exactly on
  a wall corner could start the spill just outside the room, so the light band curved around the
  outside of the building.
- **Selecting a token no longer stalls the canvas for a second on large lit scenes.** Lights were
  rebuilt three times over for every selection; the repeats are now recognized as no change. Animated
  lights and light spill through windows no longer force a full rebuild when nothing changed either.
- **Areas hidden behind walls no longer flash into view as a token moves.** When another module
  hides ground in a ring around an area, such as everything just outside a walled town seen from
  above, the hidden ground could briefly show (grayed, for a token with darkvision) as the token
  moved.
- **Revealed areas that overlap a token's view are no longer drawn dark.** Depending on how the
  outlines were drawn, the overlap could cancel out and be shaded as unseen ground.
- **The light level tooltip reads Dark over a roof nobody can see.** It used to report the roof's
  light even where the roof was hidden in fog.
- **The light level tooltip no longer calls a token Dark just because it stands where you cannot
  see the ground.** A token you can see (over a wall, for example) now shows the light it stands in.
- **The light level tooltip no longer calls ground enclosed by hidden ground "unseen".** When another
  module hides an area with a gap in its middle (the ground inside a ring of low walls seen from
  above, say), the tooltip treated the visible gap as hidden too. The picture was already right;
  only the tooltip was wrong.
- **Dark areas no longer get explored on scenes with global illumination.** Ground the module shows
  as dark, such as inside a darkness or a room cut off from global illumination, was recorded in fog
  of war whenever a token had line of sight to it, even though nothing there could be seen. Only
  lit ground, and ground within a token's darkvision, is explored now. Fog already explored this way
  stays explored until fog is reset on that scene.
- **A light put out by darkness no longer explores fog.** A torch carried into a *darkness*, or a
  light entirely covered by magical darkness, went dark on screen but still recorded its whole
  radius as explored for anyone with line of sight to it. It now reveals nothing while it is out.
- **Deselecting a token with low-light vision no longer explores extra fog.** With vision sharing
  on, releasing a token that has low-light vision briefly showed every shared token's view with
  lights at low-light size, and fog recorded it. Lights now resize before the view changes.
- **Roofs no longer show the rooms beneath them.** An overhead tile set to **Restricts Light** showed
  the light level of everything under it: a dark interior, a lantern in a room, light through a
  window. It now shows the scene's outdoor light level, and only a light placed higher than the roof
  lights it, matching how Foundry treats a roof. When the roof fades for a token underneath, the
  rooms show through as before. The light level tooltip now reports the roof's level over a roof,
  instead of the room's.

### Changed
- **Overlapping lights no longer stack their color.** Where two lights overlapped, their tints added
  together, making the overlap look brighter than either light. The strongest tint now wins. Lights
  of different colors still mix where they overlap, but less strongly than before.
- **With Wall Height installed, a light effect on a token shines from the token's height.** Walls
  lower than the token no longer block it, and walls taller than it still do, the same as a light
  set on the token itself. Before, it was judged from the height of whichever token you had
  selected, so the same lantern could cast different shadows for different viewers.
- **The light section keeps its place on the Advanced tab.** Sections added by modules sharing the same sheet kit now sort alphabetically below Script Calls, instead of in whichever order their render hooks finished — which could change every time the sheet redrew.
- **Show light level** is saved per user instead of per browser, so a player's choice follows them to
  any device. A choice saved under the old per-browser setting is not carried over and starts from
  the default (off).
- The **Emits Light** section is hidden on items that don't emit light. Tick it under **Optional Sections** on the Advanced tab to show it (shared sheet kit 1.8.0).

### Added
- **Light badge on tokens.** A token with a light effect on it shows a small flame on its right
  edge, in the light's color, or a violet moon for darkness. Each user can turn it off with **Show
  light badge on tokens**.
- **API: withheld regions.** Another module can hide areas of the map from a particular observer:
  they stay fogged and unexplored, for ordinary sight and darkvision alike, as if a wall stood in the
  way. See `API.md`.
- **API: `sceneTierUpdate(tier)`** returns the scene update that `setSceneTier` would write, so
  another module can include a light level in an update of its own. See `API.md`.
- **Skylights.** A new **Openings** checkbox on the *Restrict Global Illumination* region behavior
  lets light spill across that region's own outline wherever no wall stands on it. Cut a hole in the
  region with Foundry's hole tool and the sky reaches the floor there, falling off into the room from
  the hole's edge the same way it does through a window. Because a hole is simply ground the region
  does not cover, a skylight brightens at dawn and goes dark at dusk on its own. The same tick also
  softens a region edge that runs across open floor, such as a gap in a wall line or a cave mouth
  drawn as a region rather than walled. Off by default on every region, and walls still block whether
  it is ticked or not.

### Fixed
- **No more hard-edged blocks in light gradients near walls.** Where the edge of a light ran up to a
  wall, the softening stopped short of the wall in a straight line, leaving a sharp rectangular
  step. The softening now runs right up to the wall without crossing it, so light still does not
  bleed through walls.
- **Low walls that a light shines over no longer sharpen its edges.** With Wall Height, a wall
  lower than a light was still treated as blocking it for softening. A low wall now keeps edges
  sharp only while it actually blocks some light.
- **Module settings take effect on the first change.** Changing a setting from the console or a
  macro sometimes applied the previous value, so a switch could take two presses to change anything.
- **A token's preview no longer explores fog through magical darkness.** With drag vision on, the
  ground seen from a drag's destination past a magical darkness stayed explored after the drag was
  cancelled, even though the token never went there. The same applied to a blinded token. Their
  view now shows without being recorded, as Foundry intends.
- **Areas hidden by magical darkness are drawn correctly when the visible area is in several
  pieces.** Only the last piece had its hidden areas cut out. No current scene can produce this, but
  upcoming features will.
- **Adding or changing an entry in a sheet section no longer jumps the sheet back to the top of
  the tab.** Sections from the shared sheet kit now restore the scroll position once they have
  drawn.
- **Light spill stayed bright after the scene was darkened.** Turning the scene down from Bright
  could leave windows spilling Bright light, sometimes outward into the yard and on into other
  buildings, until the scene was set to Dark or the region was toggled. Spill now judges the light
  outside a window without counting its own earlier output.
- **A scene with no tokens on it stopped updating.** Changing global illumination, the darkness
  level or the ambient colours left the picture as it was until a token was placed. The module now
  listens for the scene's own ambience changing rather than relying on a signal that only travels
  through tokens.
- **Deleting the last token left its point of view on screen.** The lighting stayed as that token had
  seen it, and nothing shifted it until another token was placed or the scene was reloaded. Deleting
  a token now redraws, which it never did - a token being removed is the one change that cannot
  announce itself the way every other token change does.
- **A light effect stopped following its token after the token was selected.** Once you had
  selected or deselected a token, a light given to a token from the HUD (or by an item or buff) was
  drawn one move behind as the token walked, until you clicked off it again. Only the client doing
  the selecting was affected. The light now follows on every move.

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