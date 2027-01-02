# PF1 Lighting

A complete overhaul of Foundry's lighting system to match Pathfinder 1e's rules on lighting.

**Manifest URL:** `https://github.com/Hamilcarbarcas/pf1-lighting/releases/latest/download/module.json`

## Requirements
- Foundry VTT v14
- PF1e system v12.2

## Contents

- [Core features](#core-features)
  - [New lighting model](#new-lighting-model)
    - [Discrete levels](#discrete-levels)
    - [Umbras](#umbras)
    - [Vision mode reworks](#vision-mode-reworks)
  - [Light sources](#light-sources)
    - [Darkness sources](#darkness-sources)
  - [Presets](#presets)
  - [Light effects](#light-effects)
    - [Quick Light Settings](#quick-light-settings)
      - [Tile lights](#tile-lights)
    - [Inventory](#inventory)
    - [Light badges](#light-badges)
    - [Fuel](#fuel)
    - [Light on an item](#light-on-an-item)
    - [Light Effects Menu](#light-effects-menu)
    - [Move one light effect](#move-one-light-effect)
  - [Overlapping increases](#overlapping-increases)
  - [Ambient lighting changes](#ambient-lighting-changes)
    - [Interior regions](#interior-regions)
      - [Light spill](#light-spill)
      - [Skylights and openings](#skylights-and-openings)
    - [Roofs](#roofs)
  - [Light level tooltip](#light-level-tooltip)
  - [Token Vision](#token-vision)
  - [Roll Bonuses light level](#roll-bonuses-light-level)
- [Configuration](#configuration)
  - [Edit Light Sources](#edit-light-sources)
  - [Edit Presets](#edit-presets)
  - [Light Spill](#light-spill-1)
  - [Visuals](#visuals)
- [Compatibility](#compatibility)
- [Performance](#performance)
- [More](#more)

# Core features

- Light levels are now defined as discrete values (supernatural dark, dark, dim, normal, bright)
- Light sources can increase light levels in addition to static light values
- Darkness sources reduce light levels
- Magical darkness reduces the brightness of areas viewed through it
- Mundane lights have no effect within magical darkness sources
- Magical daylight cancels darkness effects in its area
- Indoor spaces can be defined that ignore ambient lighting
- Low-light vision, Darkvision, See in Darkness, True Seeing and Blindsight all tooled to work RAW
- Creatures with vision can be marked **Sightless** and perceive only by their other senses (scent, blindsight, etc.)
- Token lighting based on light-producing items, including limited use time and fuel constraints.

## New lighting model

The lighting model has been reworked. The scene's lighting is now determined by an underlying model that
calculates the light level across the scene (from the perspective of selected tokens if eligible) based
on scene lighting and light/darkness sources, accounting for any special vision modes the selected token(s)
may have. This model is then rendered, giving each zone its configured brightness and blending
transitions between light levels. Light source colors and animations are preserved and rendered as well.

Token vision is also modified by the model, hiding any tokens that cannot be seen based on lighting 
conditions and vision modes. This is a subtractive process, and does not inhibit Foundry hiding tokens 
based on line of sight or invisibility.

![Example Model Render](assets/model.png)

### Discrete levels

| Light Level | Examples |
| --- | --- |
| **Bright** | Full daylight, daylight spell |
| **Normal** | Torchlight, light spells |
| **Dim** | Shadowy illumination, darkness spells |
| **Dark** | dark rooms, darkness spells |
| **Supernatural Dark** | *Deeper darkness* |

All lighting is built on these levels. Light sources can set or increase levels, darkness sources can
set or reduce levels.

Light levels are absolute brightness, not a brightening effect. In core Foundry, lights become brighter
or dimmer based on global illumination levels (bright light in a dark scene is darker than bright light
in a bright scene). Now each level has a set brightness, and global illumination instead sets the
baseline level for the scene.

### Umbras

Looking **through** a magical darkness lowers the light level of everything past it to the darkness's
own level. A lit room seen through a *darkness* is as dark as the spell area, and a creature with
ordinary sight cannot see tokens or scene areas beyond an area reduced to dark by a magical darkness.
Standing **inside** an area of magical darkness shadows every direction - the umbra is 360°.

Non-magical darkness sources have no umbra, and only affect the area within their radius.

This behavior can be turned off via `Magical darkness casts shadows` in the mod settings.

![Umbra Example](assets/umbra.png)

### Vision mode reworks

- **Darkvision** reveals all areas of non-magical darkness within its radius and renders them in
grayscale
- **Low-Light Vision** multiplies the radius of all light sources by the configured multiplier and 
reads ambient dim light as normal light ("Characters with low-light vision can see outdoors on a 
moonlit night as well as they can during the day"). LLV no longer multiplies the radius of darkness
sources.
- **Blindsight** reveals all areas of magical or non-magical darkness within its radius and renders
them in grayscale. This is an additive reveal - a blindsighted creature still sees lit areas at any 
distance in normal color. Blindsight is not suppressed by the blinded condition.
- **True Seeing** reveals all areas regardless of light level within its radius, rendering them normally.
- **See in Darkness** reveals all areas in view regardless of light level, rendering them normally.
- **Normal Vision** hides all areas in darkness or magical darkness, as well as all tokens within those
areas.
- **Sightless** blocks all vision provided by sight. This includes normal vision, darkvision, low-light
vision, true seeing, see invisibility and see in darkness. Any sight provided by other senses (such 
as blindsight) is provided in grayscale, like darkvision provides.

## Light sources
Light sources now have a **Lighting Configuration** section. Some existing controls have been moved 
into this section.

![Light Configuration](assets/lighting-config-light.png)

| Control | What it does |
| --- | --- |
| **Preset** | Apply a preset configuration |
| **Type** | Sets the source as a light source or darkness source|
| **Magical** | Magical light overrides darkness sources of lower levels |
| **Spell Level** | Set the spell level of the light effect, if magical |
| **Counts as *Daylight*** | use *daylight's* magical darkness cancelling rules for this light source |
| **Brightness** | The level this light provides outright, and the radius it provides it to |
| **Increase Brightness** | Raises the ambient light level within a given radius |
| **Active when scene is**| Set the ambient lighting window in which the source is active |

Lights can set a static light level within a certain radius, and modify the light level within a second
radius. This allows for pathfinder's rules for most light sources (e.g. Torches provide
normal light in a 20 foot radius and increase the light level by 1 step in a 40 foot radius, to a
maximum of normal light).

Light sources only increase light levels, and never decrease them. A light source set to provide normal
light in an area of bright light has no visible effect.

*Active when scene is* is the replacement for Foundry's *Darkness Activation Range*. It keys strictly
off the scene's configured light level, not the localized light level where the source is.

Selecting a preset is an instantaneous change to the light source. The source does not remain fixed
to the preset values, and changing said preset has no effect on any lights already configured by it.

### Darkness sources

![Darkness Configuration](assets/lighting-config-darkness.png)

| Control | What it does |
| --- | --- |
| **Preset** | Apply a preset configuration |
| **Type** | Sets the source as a light source or darkness source|
| **Spell Level** | Set the spell level of the darkness effect. *Mundane* is non-magical darkness |
| **Effect** | *Decrease by* n steps, or *Set level to* a specified level, along with the darkness 
floor and effect radius |
| **Active when scene is**| Set the ambient lighting window in which the source is active |

Magical darkness suppresses mundane lights and ordinary light spells of equal or lower effective
spell level in the overlapping area. A stronger light spell illuminates the reduced ground once.
The module applies suppression locally even when the source is inside the darkness. The rest of
its light remains active, subject to walls and visibility through the intervening darkness.

When darkness spells overlap, use the highest effective spell level for penetration.
For the actual reduction, the module evaluates each spell against the same ambient light
and uses the darkest result. This is a table interpretation for different darkness spells.
For example, a 4th-level Darkness and a 3rd-level Deeper Darkness block a 4th-level
Continual Flame together. In a dark cave, Deeper Darkness still makes the area
supernaturally dark. Reversing the order of the spells gives the same result.

Overlapping nonmagical limits are also a table choice. The darkest independent room
limit applies first. A darkness spell then works from that ambient level. For example,
adding Darkness to a room already capped at dark leaves it dark. Deeper Darkness can
still take it to supernatural darkness.

**Daylight** has a special interaction. If no other light spell penetrates the darkness, the overlap
returns to the prevailing ambient and mundane light. This works at any opposing spell level.
Failed magical lights remain suppressed. For example, in an unlit cave, Daylight, Deeper Darkness
and a Light cantrip leave ordinary darkness. A torch in that overlap can illuminate the cave.
Moving the spells apart restores their individual effects. Low-light vision extends what an
observer perceives without extending the spell area used for these checks.

See [Paizo’s extended FAQ](https://paizo.com/blog/illuminating-darkness).
The module checks other spells first even when Daylight itself has a higher level than the darkness.

**Table choices for edge cases.** When another light spell penetrates, the module uses
the ordinary spell-level test for Daylight too. For example, a 3rd-level Continual Flame
can penetrate 2nd-level Darkness. In the inner area of 3rd-level Daylight, the three
together give bright light. Reading [Daylight](https://aonprd.com/SpellDisplay.aspx?ItemName=Daylight)
as always muted inside darkness would give normal light instead. The FAQ does not
explicitly work through that combination.

A penetrating one-step increase in supernatural darkness starts from ordinary darkness
and reaches dim light. The module limits penetration to the original spell radius and
allows a torch inside Darkness to illuminate beyond its edge. These are interpretations
for overlapping effects.

**Decrease by** reduces the light level in the area by the given number of steps. Light sources
are suppressed prior to this reduction, so if the area includes normal light from a torch lighting
a dim room, the light level is reduced from dim rather than normal. **Set level to** overrides the
current light level and sets it to the given value.

Darkness sources do not have multi-tiered effects; they only use one radius.

Darkness sources spread their effect the same way light sources do - they are blocked by walls that 
block light just as a light source is. They are similarly not visible when outside a token's vision.
A darkness source does not show up in a token's fog as they do in core Foundry.

Animations for darkness sources render, but do not blend as well as in core Foundry.

## Presets

Eleven presets ship with the module:

| Preset | Values |
| --- | --- |
| Candle | +1 step to 5 ft |
| Torch | normal to 20 ft, +1 to 40 |
| Lamp, common | normal to 15 ft, +1 to 30 |
| Lantern, bullseye | normal to 60 ft, +1 to 120 |
| Lantern, hooded | normal to 30 ft, +1 to 60 |
| Sunrod | normal to 30 ft, +1 to 60 |
| *Continual flame* | magical, level 2 - normal to 20 ft, +1 to 40 |
| *Light* | magical, cantrip - normal to 20 ft, +1 to 40 |
| *Daylight* | magical, level 3 - bright to 60 ft, +1 to 120, counts as daylight |
| *Darkness* | magical, level 2 - one step down for 20 ft, floor of Dark |
| *Deeper darkness* | magical, level 3 - two steps down for 60 ft, floor of Supernatural Dark |

![Presets Configuration](assets/config-presets.png)

Each preset also carries an **appearance** - color, strength, falloff and animation - so a torch
flickers orange and a sunrod glows cold and steady without any further setup.

Presets can be edited, added, or removed in the mod's settings. If presets have been manually edited,
they will not be replaced or updated when the mod updates.

- **Editing a preset does not change lights already placed from it.** A preset fills fields in at the
  moment you choose it and is never read again afterwards.
- **Deleting one is harmless.** A light placed from a preset that no longer exists reads as Custom and
  renders as previously configured.
- **A preset can carry an activation range, and by default does not.** Leaving *Active when scene is*
  spanning Bright to Dark and applying the preset will not disturb a range you set by hand.

## Light effects

Token or object based lighting that can be driven by light producing items in a token's inventory.
These settings do not interfere with any configuration in the token's settings.

With [PF1 Cover and Sight](https://github.com/Hamilcarbarcas/pf1-cover-and-sight) installed, a light effect
on a token shines from the token's height, so walls lower than the token don't block it.

### Quick Light Settings

Adds a **light bulb** button to the HUD of tokens.

- **Left-Click** opens the light effect selector, or disables any current light sources if active.
- **Right-click** opens the selector whether or not something is already lit, allowing you to hot-swap
between lighting effects.

The selector lists **light sources on that actor** with the units of fuel carried beside each. A bar under the 
icon shows what is left in a lantern or a partly burned torch; hover the row for the time. A source with no fuel 
in it or carried for it is shown but grayed out.

While **Fuel use** is set to *ignore fuel* (default on), no counts are shown and nothing is grayed out; everything in the list is lightable.

A GM gets one extra row at the top, **Any light source…**, which offers every preset and ignores inventory 
and fuel entirely.

An actor carrying nothing that gives light gets no button for non-GMs.

#### Tile lights

A GM gets the same **Quick Light** button on a tile's HUD. It lists every preset and functions the 
same as the **Any light source…** option on actors.

The light moves, rotates, copies, and is deleted with the tile. While the tile is hidden it gives no light;
the same goes for a hidden token's light effects. An invisible token still gives light.

Tile configuration menus now have light settings on them as well for full light settings. Lights configured
there add an italic **As configured** row at the top of the quick light button's list.

### Inventory

Each light source on a character's **Inventory** tab has a **flame** at the end of its name: orange while lit,
gray while not. Click it to light the item or put it out. It uses the same light as the token's light bulb
button, so lighting one item replaces another, and the character needs a token on the current scene.

An item that is lit, a partly burned torch, and any lantern also show the fuel left, such as `35m 14s`. For a
stack this is the one in use. Anyone who can see the inventory sees both, but only owners can use the flame. An
unidentified item shows them to the GM only.

A GM can change the fuel left in the item's **Light** section. While **Fuel use** is set to *ignore fuel*, no fuel is 
shown.

### Light badges

A token with a light effect on it shows a small badge on its right edge: a **flame** in the
light's color, or a violet **moon** for darkness. Everyone who can see the token sees the badge. A
light set up in the token's configuration menu doesn't get one.

The badge can be disabled with **Show light badge on tokens** in the module settings.

### Fuel

A torch or candle consumes the stack you selected. Light another stack when it runs out.
Lanterns and lamps can draw from any matching stack of oil.

A light burns its fuel in game time.

- **Lanterns and lamps** use up a flask of oil when lit, and burn what is inside them. What is left stays
in the lantern when it is put out or handed to someone else. When it runs empty it refills from the bearer's 
pack, or goes out if there is nothing to fill it with.
- **Torches, candles and sunrods** are their own fuel, and are used up when they burn out. Partial use is
remembered on the item.

Fuel costs can be configured in the mod settings:

| Option | Effect |
| --- | --- |
| **Ignore fuel** (default) | Fuel is ignored |
| **Chat message only** | Nothing is taken. A message reports what was used, and you remove it by hand |
| **Remove fuel silently** | Fuel comes off the sheet with no message |
| **Remove fuel with chat message** | Both |

If fuel is set to be removed automatically, lights are extinguished when fuel is exhausted.

A stack of fuel that runs out is set to zero rather than deleted.

A light lit from an item goes with the item. Hand a lit torch over, drop it on the map, or loot it
from a pile (Item Piles), and it stays lit on whoever or whatever has it now, with its burn time
carried over. Moving one torch out of a stack leaves the light where it was.

Many basic light items are already configured to be recognized by this system. **Edit Light Sources** 
in the mod's settings allows for custom registration of more items.

### Light on an item

Items can be configured individually as light sources directly on the item as well, on the **Advanced** 
tab of its item sheet (on an item that doesn't emit light yet, tick the section under **Optional Sections** on the same tab):

| Control | What it does |
| --- | --- |
| **Emits light** | Whether this item gives off light |
| **Light preset** | Which preset it gives off, or **Custom** for a light configured on this item alone |
| **Fuel** | The item consumed while it burns, and how long one item lasts |

The edit button beside the preset opens the light configuration window, filled in from the selected
preset, so an item can start from a preset and change only what differs. Saving it switches the item to
**Custom**. Switching back to a preset keeps the custom light saved for later.

A blank fuel field defaults to a light source that works indefinitely.

Settings on an item override any configuration for said item name in the mod settings.

The same section appears on **buffs**, and applies whenever the buff is active.

### Light Effects Menu

The **lighting controls** section has a new button that opens a list of every light effect on the 
current scene - what it is on, what it emits, its source, what fuel it uses, and when it ends. 
Clicking an entry's name pans to it; the **×** disables that light source.

GMs can use the eye icon to **Cover** or **Uncover** an attached light or darkness effect.
Covering a source hides its emission and token badge while its duration and fuel use continue.
Other effects on the same bearer are unaffected. Uncovering restores the effect at the bearer's
current position if the source is still valid. A different item chosen in the same HUD slot
starts uncovered. Use **×** to end the effect.

### Move one light effect

Right-click the light button on a token you own. Choose **Drop light** beside the
effect, then click a point inside the map. **Attach to token** moves it to a
visible token you control. Select a point with just one eligible token.
**Return to owner** brings it back. Right-click or press Escape to cancel.
GMs can also use the controls in **Light Effects**.

These actions move the light. Its original item or spell stays with its owner
and keeps its fuel, duration and cover. A dropped light keeps its direction,
elevation and level. An attached light follows the new bearer. Deleting the
temporary bearer suppresses the light until a GM returns or moves it. Deleting
the original source ends the effect.

The window shows the original owner and current location. Click the location to
pan there. Status describes the whole source. Darkness may affect only part of a
light's footprint. The fuel column shows time left in the current unit, and
**Ends** shows the remaining duration of a timed effect. Expired or extinguished
effects stop emitting and disappear when their records are cleared.

Handing the physical item to someone else replaces its temporary placement.
Automatic relighting matches a single compatible arrival by name, type, compendium
source, quantity and initiating user within five seconds. Identical transfers can
be ambiguous. Check the recipient's light if several items moved at once or their
light slot was already in use. An identical unrelated arrival can also match.

## Overlapping increases

Overlapping regions that increase a light level stack, up to the cap configured on each light source.
For example, torches increase the light level one step to a radius of 40 feet (to a maximum of normal
light). If two torches on a dark scene have overlapping areas, that area is increased two steps,
providing normal light.

Light colors do not add up where lights overlap: the strongest tint wins, so an overlap is only as
colorful as its most colorful light.

![Overlapping Light Sources](assets/overlap.png)

## Ambient lighting changes

As the new lighting model operates at discrete light levels, the scene config's **Lighting** tab now 
has a **Light level** dropdown - Bright, Normal, Dim or Dark - in place of Foundry's darkness slider.

![Scene Lighting Controls](assets/scene-lighting.png)

**Lighting controls** now has four buttons to set the ambient level - *Set ambient light to Bright / 
Normal / Dim / Dark* - replacing Foundry's *Transition to Daylight* and *Transition to Darkness*. 
They change the scene instantaneously rather than as a gradual transition.

![Scene Lighting Buttons](assets/lighting-controls-ambient-buttons.png)

A scene with **darkness locked** shows no buttons, as Foundry refuses changes to it.

### Interior regions

Added a new **region** behavior, **Restrict Global Illumination**, allowing modification of the ambient
lighting conditions within its area with options for **Light Level** and **Mode**.

 - **Maximum** sets the selected light level as the region's ceiling, blocking ambient light from
 increasing it beyond this level
 - **Minimum** sets the selected light level as the region's floor, preventing ambient light from
 reducing it beyond this level
 - **Set to** overrides the scene's ambient light within the region, setting it to the selected light
 level instead.

![Region Behavior Controls](assets/region-behavior.png)

This region behavior only impacts the ambient light level, and has no effect on any light or darkness
sources within it.

Core's own *Adjust Darkness Level* behavior is untested and will likely not behave well with this 
mod.

#### Light spill

An optional feature, **Light Spill** allows light to enter an interior region through windows and open
doors (or any wall that does not block light).

A wall counts as an opening if its **Light** restriction is *None*, *Proximity* or *Reverse
proximity*.

This light spreads from an opening rather than providing sharp lines the way normal light sources do.
It will spread around corners and fill the space, reducing in brightness the further it gets from its
source, more closely mirroring natural diffused light.

- A darkness over the window dims what comes through it.
- If the ambient light is not brighter than the room, light spill is not computed.
- A light source outside a window does not trigger light spill - it casts its light through as normal.
- Multiple windows in a room are calculated in one pass.

Light spill is treated as global illumination by everything else in the module - the readout, what a 
creature can see, perception, and any darkness sources covering it.


![Light Spill Bright](assets/spill-bright-windows.png)
![Light Spill Normal With Open Doors](assets/spill-normal-windows-doors.png)

Light spill can be enabled/disabled in the mod's settings.

#### Skylights and openings

The **Openings** option on a *Restrict Global Illumination* behavior lets light spill across that 
region's own outline wherever no wall is standing on it. This does not change the behavior of any
walls that share an edge with the region, but does allow light spill on region edges that do not
have any walls as though it were a window.

If enabled, a hole cut in the interior region will act as a skylight, spilling light from it.

This setting is off by default.

### Roofs

A tile with **Restricts Light** ticked (on its **Overhead** tab) acts as a roof. It shows the
scene's outdoor light level, not the rooms beneath it, and the lights inside do not light it. A light
placed higher than the roof still does. When the roof fades for a token underneath, the rooms show
through as normal. The light level tooltip follows suit, reading the roof where it is drawn and the
room where it has faded.

A tile without **Restricts Light** is lit like the ground under it, the same as core Foundry.

## Light level tooltip

A tooltip beside the pointer showing the light level under the cursor, or of a hovered token. **Alt+L**
toggles it by default.

![Light Level Tooltip](assets/tooltip.png)

The tooltip can also provide context for the cause of a light level, such as "Dim · reduced from 
normal", "Bright · darkness cancelled by daylight", "seen through darkness", or "out of sight behind 
a wall" (GM only).

![Light Level Tooltip With Explainer](assets/tooltip-explain.png)

The tooltip reports what the view shows rather than what the scene holds, so ground the viewer 
cannot see reads **Dark**: a wall between the viewer and a point hides its light level the same way 
a magical darkness lowers it.

Hovering a token also shows its name. If a player does not have permission to read the nameplate of a 
token it instead reads `???`.

Token readouts report the level that **most of the token** is in: the highest level reached by more
than half of its sample points (the center and four points halfway to its corners; for a token larger
than one square, the center of each square it covers and its center). Three of five points lit means lit.

## Token Vision

When enabled, a GM's view is restricted to what is visible to the selected token(s). This includes
lighting, fog, and other token visibility. It can be toggled from mod settings, a button under token 
controls, or a hotkey (**Alt+O** by default).

- **On** (default) - selecting a token as GM shows you what that token perceives.
- **Off** - you keep full GM vision regardless of selected tokens

With two or more sighted tokens selected, **GM vision with several tokens selected** determines how
the light is rendered. The default is full GM vision, but it can be configured to instead render the
first selected token or combine the vision of all tokens. Note that combined vision can significantly 
impact performance based on the amount of lighting in the scene and number of tokens selected.

This setting has no effect on non-GM users.

## Roll Bonuses light level

With [Roll Bonuses](https://github.com/dmrickey/fvtt-ckl-roll-bonuses) installed, items gain a
**Light Level** target: the bonus applies only while a token's light is **at**, **above**, or
**below** a chosen level.

- **Whose light** - Self, Target, Self or Target, or Self and Target. With several targets, every
  target must match.
- A token's light is the level **most of the token** is in (as in the readout), read from the map
  rather than from anyone's view.

# Configuration

![Configuration](assets/config-main.png)

| Setting | Effect |
| --- | --- |
| **Light Sources** | Which items give off light when lit, and what they burn |
| **Lighting Presets** | Edit preset lighting configurations |
| **Light Spill** | Configure the effects of light spill |
| **Visuals** | Configure visual effects of lighting |
| **Fuel use** | Whether lit sources burn indefinitely, consume fuel, announce it, or both |
| **Show light level** | light level tooltip. **Alt+L** to toggle by default |
| **Light level is GM only** | Whether players can enable light level tooltip - on by default |
| **Light level details** | Tooltip lighting details. GM only |
| **Magical darkness casts shadows** | Umbra effect for magical darkness |
| **GM sees token vision** | GM only. Also **Alt+O** and a token-control toggle |

## Edit Light Sources

Which items give off light when they are lit, what they give off, and what they burn. The list
ships with Pathfinder's own kit - torches, candles, lamps, both lanterns, sunrods and everburning
torches - and an untouched world tracks that list as the mod changes it.

| Field | What it does |
| --- | --- |
| **Item name** | Matched against the item's name, ignoring capitalization |
| **Also called** | Other names for the same thing, separated by semicolons |
| **Light preset** | What it gives off |
| **Fuel** | The item consumed while it burns, and how long one of them lasts |

Leave the fuel name blank and it burns indefinitely; name the item itself and it consumes itself,
the way a torch does.

Items are matched **by name**, so a world playing in another language, or with a differently named
lantern, edits the list here. An item that carries its own light settings on its **Advanced** tab
ignores the list entirely - see [Light on an item](#light-on-an-item).

## Edit Presets

![Edit Presets](assets/config-presets.png)

You can add, duplicate, delete, and rename presets here. **Edit light** opens Foundry's own light
configuration sheet for the selected preset, so a preset can hold everything a placed light can -
radii, angle, rotation, color, animation, and every advanced option - alongside this module's own
**Lighting Configuration** section.

Position fields (coordinates and elevation) are hidden, since a preset is not anywhere.

Changes made in that sheet are held in the preset window and are only written when you press
**Save** there.

## Light Spill

![Configure Light Spill](assets/config-light-spill.png)

You can enable/disable light spill, set the falloff distance of each brightness level, and change
the grid resolution used to calculate it here.

Light falloff is cumulative, so a bright source spills bright light for the configured bright distance, 
then normal light for the configured normal distance, then dim light for the configured dim distance.

Grid resolution determines how fine the calculation for light spill is. It is highly recommended to
use an even multiple of a scene's grid size for increased accuracy (most walls follow grid lines - 
using an even multiple keeps it grid aligned and results in no induced error for said walls regardless
of resolution). Calculation time increases exponentially with smaller resolutions. Calculations only
occur when spill lighting is changed (changing global illumination, editing walls, or opening a door),
but calculation time can increase to several seconds with a small enough value.

## Visuals

![Configure Visuals](assets/config-visuals.png)

These changes are purely aesthetic, and have no impact on the underlying model that calculates light.

Four **Darkness levels** - Bright, Normal, Dim, Dark - set how dark the ground at each level is painted,
from 0 (full daylight) to 1 (unlit). Lower brightness levels should have higher values. Supernatural 
Dark is drawn at the same level as Dark and differentiated by the darkness effect's own overlay. These
settings change the brightness of light sources along with global illumination, so all light levels
maintain parity.

**Brightness transition width** gives the blurring effect between brightness levels. Setting to 0
makes every transition a sharp line.

**Unseen ground dimming** is how dark areas outside your field of view but previously explored are.
Default for core Foundry is 0.5, but this mod makes all areas outside your field of view dark, which
already acts to darken it. Areas hidden by fog remain black and are unaffected.

**Obstructed ground memory** is how lightly explored ground is fogged when the only thing hiding it
is something low, such as the strip behind a short wall seen from above (another module decides which
ground that is). 0 fogs it like any other unseen ground; 1 makes it as bright as if it were seen, and
it is never brighter. That ground also shows its current light level. Unexplored ground stays black.

**Obstructed ground edge fade** is how far, in grid squares, that ground fades into the ground beside
it that is in view: its light, light color, and fog blend across instead of stopping at a line. 0 leaves
only Foundry's own soft edge.

**See-in-darkness brightness** adjusts how bright terrain looks to a creature with *see in darkness* 
or *true seeing*. Foundry lightens this vision type by default; negative values dim it back toward 
a normal vision.

# Compatibility

This module **overrides Foundry's underlying lighting and vision systems**. It replaces how the scene 
is lit, how darkness is swept, how detection modes answer, how the darkness-level texture is painted, 
and how desaturation is applied.

**Anything else that touches Foundry's vision system is likely to conflict.** That includes modules 
that patch detection modes, replace vision or light source classes, draw their own lighting layer, 
or manipulate the darkness level directly.

# Performance

**Light spill can be an expensive feature.** It uses a flood-fill algorithm across an interior region's 
floor, and the cost rises with the region's area and the number of doors and windows along its border.

It is recomputed only when the lighting actually changes - a door opening or closing, a wall edited, 
the scene's ambient level moving, or a darkness crossing a window. It does **not** run per frame or 
per token move. Heavy wall editing on a map with several windows will likely be your worst case.

If a scene is slow:
- **Break large interiors into smaller regions.** One region per room costs far less than one region 
wrapping a whole floor plan.
- **Raise the Grid resolution number** in *Configure Light Spill*. It is the size of the flood-fill 
cell in pixels (default 25), so a **larger** number means fewer cells and less work. Lowering it 
increases cost exponentially. The images below show the difference between a 25 pixel and 5 pixel
fill - the 5 pixel fill takes 25 times as long to process. The example light fill image above uses
a 25 pixel fill algorithm - lighting is smoothed and does not show the pixelation, higher resolution
only matters for determining the accuracy of lighting lines along walls and other light barriers.

![Light Spill at 25 Pixels](assets/spill-25-pixel.png)

![Light Spill at 5 Pixels](assets/spill-5-pixel.png)

**Dragging many tokens at once as a GM with token vision on** can be another slowdown point. A token's
vision model is re-calculated repeatedly as it moves across the scene, and with several tokens it
recalculates for each of them. Selecting several tokens shows full GM vision by default, which avoids
this; **GM vision with several tokens selected** changes that.

**Vision update interval while moving** sets how often a moving token's vision and light update. Raising
it makes movement smoother on large scenes, with the edge of vision and light trailing a little further
behind the token. If updates are slow on a busy scene, they space out on their own, as far as about eight a
second. While something moves, other tokens check whether they can be seen in turn, so one may appear or
vanish a moment late, and the rest catch up within a moment of it stopping. 0 updates every frame and checks every token.

# More

- **[DEBUGGING.md](DEBUGGING.md)** - Many console commands were implemented in development of this
mod. They remain available for testing purposes if desired.
- **[API.md](API.md)** - An API is in place to provide lighting data for system automation in other
mods, such as light sensitivity, stealth checks, or concealment.