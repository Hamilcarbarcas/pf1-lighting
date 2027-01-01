# Release announcements

## [0.3.2] - 2026-12-31

## PF1 Lighting V0.3.2 (Beta)
V12.2 Compatibility Update. Requires Foundry v14 and Pathfinder 1e v12.2+.

**Added**
- API support for sunken regions, such as pits.

**Fixed**
- Lights no longer stay drawn in their old spot when moved or raised in an enclosed space.
- Vision fixes for blindsight, darkvision, and low-light vision.
- Small fixes to candle light, item light settings, and performance.

Full changelog: https://github.com/Hamilcarbarcas/pf1-lighting/blob/main/CHANGELOG.md

Manifest URL: https://github.com/Hamilcarbarcas/pf1-lighting/releases/latest/download/module.json

## [0.3.1] - 2026-12-23

## PF1 Lighting V0.3.1 (Beta)
Small fixes, plus support for the PF1 Cover and Sight module. Requires Foundry v14 and Pathfinder 1e v12.0+.

**Changed**
- Faster loading.

**Fixed**
- Light badge on tokens no longer shows as an empty box.
- Wall umbras keep a sharp edge where they meet darkness or the end of sight.
- With PF1 Cover and Sight, a token's light follows changes to its Token Height right away.

Full changelog: https://github.com/Hamilcarbarcas/pf1-lighting/blob/main/CHANGELOG.md

Manifest URL: https://github.com/Hamilcarbarcas/pf1-lighting/releases/latest/download/module.json

## [0.3.0] - 2026-12-20

## PF1 Lighting V0.3.0 (Beta)
V12 Compatibility Update. Requires Foundry v14 and Pathfinder 1e v12.0+.

**Added**
- Light badge on tokens: an icon marks tokens carrying a light effect.
- Tile lights (GM): allows tiles to act as light sources.
- Lit items stay lit when handed over, dropped, or looted from Item Piles.
- Custom lights on items and buffs.
- Skylights: allows holes cut into interior regions to provide light.

**Changed**
- A token's light level is now what most of it is standing in, not its brightest point.
- Overlapping lights no longer stack their color to create overly bright areas.
- Better performance: vision updates asyncronously.

**Fixed**
- Lots of visual cleanup around light color, darkness edges and walls.
- Fog of war no longer marks unseen ground as explored.
- Light spill no longer lights exteriors by mistake.

Full changelog: https://github.com/Hamilcarbarcas/pf1-lighting/blob/main/CHANGELOG.md

Manifest URL: https://github.com/Hamilcarbarcas/pf1-lighting/releases/latest/download/module.json

## [0.2.0] - 2026-09-09

## PF1 Lighting V0.2.0 (Beta)
Still in beta, so expect a few rough edges and please report any bugs or issues you find.

A complete overhaul of Foundry's lighting and vision systems to match Pathfinder 1e's rules on lighting.

- Light and darkness sources, RAW — a source can set a level outright and raise existing levels, so a torch is normal light to 20 ft and one step up to 40. Darkness suppresses lights of equal or lower spell level, daylight cancels darkness, and overlapping increases stack up to each source's cap.
- Umbras — look through a magical darkness and everything beyond it drops to the darkness's own level. Stand inside one and it shadows all 360°.
- Vision modes retooled — Darkvision, Low-Light Vision, Blindsight, True Seeing and See in Darkness each behave per system rules, plus a new Sightless flag for creatures that perceive only by other senses.
- Token light effects — a button on the token HUD lights the torches and lanterns in that actor's inventory, as well as items and buffs that carry their own light config.
- Interiors and light spill — a region behavior that caps, floors or overrides ambient light indoors, with optional diffuse light spilling in through windows and open doors.
- Light level tooltip — reads the level under your cursor or on a hovered token, and tells you why: "reduced from normal", "darkness cancelled by daylight", "out of sight behind a wall".
- presets ship configured — candle through bullseye lantern, light, continual flame, daylight, darkness, deeper darkness — each with its own color and animation, and all editable.

https://github.com/Hamilcarbarcas/pf1-lighting

Manifest URL: https://github.com/Hamilcarbarcas/pf1-lighting/releases/latest/download/module.json
