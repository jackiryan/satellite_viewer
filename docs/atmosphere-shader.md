# The Earth and atmosphere shaders

How the globe gets its color from space, and what each parameter in `parameters` in
`src/earth.js` does. The code is in `src/shaders/common/atmosphere.glsl` (the air),
`src/shaders/earth/earthFragment.glsl` (the disk) and
`src/shaders/atmosphere/atmosphereFragment.glsl` (the glow beyond the limb).

## The idea

Every pixel of the disk is built in the same five steps, in this order:

1. **What is on the ground.** The Blue Marble albedo. It is an atmospherically corrected
   surface reflectance: the open ocean in it is only `(0.004, 0.008, 0.036)` in linear RGB,
   which is what water itself reflects. Nothing in the texture is "air". Sea ice is drawn
   over the sea here too.
2. **What light falls on it.** Direct sunlight, dimmed and reddened by the air it crossed on
   the way down (`sunTransmittance`), times the cosine of the sun's elevation; plus blue
   skylight (`skyIrradiance`), which carries on past sunset as twilight. Cloud shadows block
   only the direct part.
3. **What leaves the surface toward the camera.** Lambertian ground and cloud tops, the
   two-stream exchange between a cloud and the ground under it, the sun glint off the sea,
   and on the night side the city lights, which switch on all at once a little before sunset
   and twinkle while they are on.
4. **The observer** (`observerAdaptation`). The eye adapts to the light around what it looks
   at, so the dim ground near the terminator is brightened, and the night texture's dark ground
   fades in as it adapts to the dark. This is the one step that models perception rather than physics, and it
   only touches the light reflected by the surface and clouds, never the air's or the sun
   glint's.
5. **The air between the surface and the camera** (`scatterAlong`). The surface's light is
   attenuated by that air, and the sunlight the air scatters toward the camera is added.

The limb glow uses step 5 alone, along rays that miss the Earth, so the air at the edge of the
disk and the glow outside it are the same thing drawn twice.

### Geometry: the mesh and the true sphere

The globe is a 64 × 64 `SphereGeometry`, a polygon inscribed in the sphere: mid-triangle, the
mesh is up to ~8 km inside the true surface, more than the aerosol's 1.2 km scale height (3.6 km
stretched). So the air is always computed to the **true sphere**: `trueSurface()` in the Earth
shader steps back along the view ray from the mesh point to where the ray meets the sphere, and
the view ray's air ends there. (Ending it at the mesh point made the air thicker in the middle
of every triangle than at its edges, which showed as rows of beads, one per triangle, along the
limb and the terminator.) Textures and the surface's lighting still use the mesh point's
direction, as before.

The same polygon leaves a sliver along the edge of the disk where a line of sight misses the
mesh but passes inside the true sphere. The glow shader treats those rays as grazing the
surface, so the glow runs right up to the mesh. (It used to discard them, which drew a thin
dark line between the disk and the glow.)

Both shaders add half an 8-bit level of noise to their output (`ditherOutput()`): the twilight
and the outer glow are gradients across only a few display levels, which otherwise band.

Radiance units: a white Lambertian surface under overhead sunlight is `1.0`, so where the sun
is high and the air thin the texture shows unchanged. `renderer.toneMappingExposure` (1.3 in
`viewer.js`) then scales everything as before.

### The air

The atmosphere is three things, each with a vertical optical depth per color channel, i.e.
the fraction of the overhead sun's light that channel loses on its way straight down is
`1 - exp(-depth)`:

| | what | profile | default depth (R, G, B) |
|---|---|---|---|
| Rayleigh | air molecules; scatter blue ~6x more than red | exponential, 8 km scale height | `0.046, 0.108, 0.265` |
| ozone | absorbs, mostly orange-red (Chappuis band) | given the Rayleigh profile | `0.040, 0.015, 0.0` |
| Mie | aerosol haze; grey, scatters mostly forward | exponential, 1.2 km scale height | `0.04` |

The optical depth along any ray comes from a small table of air columns (`src/atmosphereTable.js`).
For each height from the ground to the top of the atmosphere and each angle from straight up
to the horizon, it holds how much of each profile lies along the ray to space (the Chapman
function). It is computed by numerical integration when the globe is created, which takes a
few milliseconds. Each texel stores the column relative to the column straight up from that
height. That ratio barely changes with height, so a 256 × 16 half-float table is accurate to
0.1% (`scripts/chapman_check.py` checks it). The shader multiplies the exponential falloff
back in. A ray pointing below the horizon takes two lookups: twice the horizontal column from
its lowest point, less the column up the mirror-image ray. So finding how much sunlight
reaches a point is one texture read and two exponentials, with no inner loop toward the sun.

`scatterAlong` walks a view ray in 8 segments (6 on phones and tablets, 12 for the limb glow).
For each segment it takes the exact transmittance across it from differences of air columns,
and the light it scatters toward the camera is *the light that segment removes from the view
path*, lit by the sun at the segment's middle and weighted by the phase functions. Extinction and in-scatter are
therefore always consistent: a thick stretch of air both hides what is behind it and glows,
in proportion. Light scattered more than once is approximated by a boost proportional to how
much of the path was scattered at all (`multipleScattering`).

### Why the old shader looked the way it did

The old `common/atmosphere.glsl` dimmed the surface by `exp(-k * path)` with
`k = (0.133, 0.197, 0.349)` and `path = 3 * (airMass - 1)`, and added back
`0.4 * (1 - exp(-k * path / 5))`. The two are not related to each other: the extinction was
three times a real atmosphere's and the in-scatter about a quarter of what that much air
would scatter. At a view angle of 70° from vertical (`muView = 0.3`) a white cloud lost
`(60%, 74%, 91%)` of its red, green and blue and got back only `(0.07, 0.09, 0.15)`, which
is the orange band of cloud that shows a third of the way in from the limb. The same
mismatch is why the haze never whitened (the in-scatter only saturates at `path ~ 15`, well
past the limb) and why the glow was lit with a reddened sun. The ocean was purple because
the Blue Marble's water color (blue:green 4.5:1, no air over it) was shown as is: the real
ocean from space is mostly Rayleigh-scattered sunlight from the air above it, which is
blue-cyan, and the shader only added air "beyond the straight-down path".

With the new model, a white cloud under an overhead sun at `muView = 0.3` loses `(34%, 41%,
63%)` to the air and gets back `(0.05, 0.10, 0.24)`, and comes out `(0.66, 0.64, 0.56)`: a
near-neutral white, dimmed by the air in front of it, which is what EPIC and ISS images show
for clouds toward the limb.

## Parameters

All of these are in `parameters` in `src/earth.js`. Most can be changed live from the console
or a GUI with `earth.setParameter(name, value)`; the exceptions are noted.

### Sunlight

**`sunColor`** (`'#ffffff'`). color and strength of sunlight above the atmosphere. White means
the picture is white-balanced to the sun, as a camera in daylight is. The sun is a 5778 K
black body, slightly warm against a D65 display white: `'#ffeedd'` (linear `1.07, 1.0, 0.89`)
gives that look. Brightness goes here too (`'#cccccc'` dims everything 20%), though the
renderer's `toneMappingExposure` is the better place for an overall exposure change.

### The air

**`atmosphereHeightScale`** (`3`). The real atmosphere is thin: 8 km is about a pixel at the
default view, so the glow beyond the limb would be a hairline. This stretches the heights of
the air (8 km → 24 km, 1.2 km → 3.6 km, top 100 km → 300 km, the airglow layers at 63, 75 and
190 km → 189, 225 and 570 km) without changing how much air there
is: every vertical optical depth stays the same, so where the sun and the view are more than
~15° above the horizon the colors change by under 5%. Slant paths do change: the air mass
along the horizon goes as the square root of the Earth's radius over the scale height, so at 3×
it is 20 rather than 35. That makes the sunset band a little less red, and the limb a little
less saturated, than the real atmosphere would; it also widens the glow and the band of
twilight air past the terminator. `1` is the real atmosphere. It can be changed live:
`setParameter` remakes the table of air columns and the shell the glow is drawn on. The shaders
assume the camera is outside the atmosphere, which with `viewer.js`'s closest zoom (7 units
from the center) holds for values up to about 26 (with `airglowHeight` under 84 km, which keeps
the green airglow layer inside the atmosphere). The red airglow reaches much higher (to 330 km
before the stretch, with the defaults) and is drawn as seen from outside it, so with it on, keep
this under about 7.

**`rayleighDepth`** (`[0.046, 0.108, 0.265]`). Vertical optical depth of Rayleigh scattering in
the red, green and blue channels: Bruneton and Neyret's (2008) widely used values, at 680, 550
and 440 nm. This is the single most important color setting:

- The **blue : red ratio** (5.8 here) sets how blue thin air is and how red the sun becomes
  near the terminator. It gives a deep, saturated ocean and limb, close to EPIC's narrow-band
  natural-color composites. `[0.051, 0.099, 0.238]` (ratio 4.7), derived spectrally for the
  sRGB primaries from the sea-level value `tau(550 nm) = 0.098`, is a little paler;
  `[0.065, 0.098, 0.21]` is flatter and greyer.
- **Scaling all three together** is the amount of air. It raises the haze over the disk, the
  blue over the ocean, and how soon the limb saturates to white. It also moves the
  terminator's reddening inward.

**`ozoneDepth`** (`[0.040, 0.015, 0.0]`). Absorption by ozone (300 Dobson units), which sits in
the red channel because the Chappuis band peaks near 600 nm. It only matters along long
paths: it keeps the twilight band and the thick air at the limb blue rather than letting
them drift to yellow. `[0, 0, 0]` removes it.

**`mieDepth`** (`0.04`). Aerosol optical depth at 550 nm, grey. `0.04` is a very clean marine
atmosphere, `0.1` a global average, `0.3` and up dusty or polluted. More aerosol whitens the
haze over the disk, whitens the ocean, and brightens the limb when the sun is behind the
Earth (aerosols scatter forward). If the haze looks too blue and too clean, raise this; if
clouds near the center of the disk lose contrast, lower it.

**`mieAlbedo`** (`0.9`). Of the light aerosols take out of a beam, the fraction they scatter
rather than absorb. Sea salt and sulfate are near 1; soot and dust pull it down toward 0.7,
which darkens the haze without changing its reach.

**`mieAnisotropy`** (`0.76`). Henyey-Greenstein `g` of the aerosol phase function: `0` scatters
evenly, `1` all forward. Real haze is 0.7-0.8. Lower values spread the aerosol's light over
the whole disk (a brighter, whiter haze everywhere); higher values concentrate it into the
sunward limb.

**`multipleScattering`** (`2.0`). Light that is scattered more than once before reaching the
camera, as a multiple of the single-scattered light, applied in proportion to how much of
the view path's light was scattered at all (so it does nothing where the air is thin and
triples the glow where it is opaque). `0` is pure single scattering: a darker, bluer limb.
Full solutions of the transfer equation sit around 1-2 for an Earth-like atmosphere. This
is the knob for how bright the white rim at the limb is.

**`skylight`** (`1.0`). Scales the diffuse skylight on the ground and cloud tops. The model
takes half of the sunlight scattered out of the direct beam on its way down as skylight,
which is about 4% of the overhead sun in red and 13% in blue. It lights cloud shadows and
the shadowed sides of cloud banks blue, and it is what is left of the daylight in the last
few degrees before the terminator, where the direct beam has been absorbed. After sunset it
carries on as twilight, falling off by a factor *e* every ~1.1° of sun depression: 0.6% of the
noon illumination at sunset, 0.005% at −6° (the end of civil twilight), close to measured
twilight illuminance (about 500 and 3 lux against 100,000 lux at noon). It also crosses the
ozone layer, which absorbs red along the long twilight paths; that is why twilight is blue (the
"blue hour"). `1.5` is a reasonable allowance for multiple scattering; `0` makes shadows black
and ends the day side abruptly at the terminator.

### Airglow

The colored lines above the limb on the night side in photographs from orbit. Atoms high in the
atmosphere, split or excited by sunlight during the day, give the energy back as light through
the night. Three layers are drawn:

| | what | real height | profile | default height | color |
|---|---|---|---|---|---|
| green | oxygen atoms recombining, 557.7 nm | 97 km, 10 km thick | Gaussian, σ = 4 km | `75` km | `#7cff00` |
| sodium | sodium left by meteors, excited by ozone, 589 nm | 90 km, 10 km thick | Gaussian, σ = 4 km | `63` km | `#ff8a00` |
| red | oxygen atoms where the ionosphere recombines, 630 nm | 250 km, 50–100 km thick | Chapman layer, scale height 20 km | `190` km | `#ff0045` |

Looking straight down through a layer its glow is faint; edge-on, past the limb, the line of
sight runs along it for a thousand kilometers or more, which makes the lines. The sodium layer
sits just under the green one, so together they are one band that runs from amber at the
bottom through yellow to a green upper edge. Below a layer's peak the line of sight still
crosses the layer on either side of its closest point, so each one's light carries on down to
the limb, falling off slowly. That is why the band is wider below than above, and why the sky
between the band and the red haze is dim red rather than black.

The red layer is a different kind of thing. Its light comes from a state of the oxygen atom that
takes about two minutes to radiate, and below 200 km a collision nearly always takes the energy
first. So the layer has a fairly sharp floor and thins out slowly upward with the air: a Chapman
layer, `exp(1 - z - exp(-z))` with `z` the height above the peak in scale heights. It is ten
times as thick as the other two and much less concentrated by looking along it, so it shows as a
wide, soft haze well clear of them.

It is also uneven, where the other two are drawn even. It is the glow of the ionosphere
recombining, and the ionosphere is patchy over hundreds to thousands of km, organised by the
Earth's magnetic field, and changes over tens of minutes. Two things are drawn
(`airglowRedPatches`):

- **Patches.** Two octaves of smooth noise set the logarithm of the layer's brightness over
  each point of the Earth. The noise is laid out in the Earth's magnetic frame (a dipole with
  its pole at 80.65° N, 72.68° W), finer across magnetic latitude than along it, so the
  patches are about 2500 km long east to west and 1000 km north to south, with detail a third
  that size; they turn with the Earth. A fourth coordinate of the noise is time, so they change
  in place rather than drift. Where the layer is brighter it is also lower, by up to about a
  scale height, as the real one is (the glow is stronger where the ionosphere has sunk into
  denser air), which is what makes the haze's lower edge uneven.
- **The equatorial arcs.** By day the ionosphere is lifted over the magnetic equator and drains
  down the field lines either side, into two crests about 15° of magnetic latitude from it.
  After sunset these are the brightest red airglow there is, and fade through the night. Here
  they are two bands 13° wide, over Colombia and São Paulo, or south China and Java, at full
  strength at dusk and gone by dawn.

Both are evaluated at each sample along the line of sight, on both sides of its closest point
(the two halves no longer match), so the patches are seen through one another along the limb
and shift against each other as the camera moves. On the disk they are taken once, where the
line of sight crosses the layer's peak.

The noise is cnlohr's [tanoise](https://github.com/cnlohr/shadertrixx/tree/main/Assets/cnlohr/Shaders/tanoise):
smooth 4D value noise from one lookup in a 64 × 64 texture of white noise, which `earth.js`
makes at startup (`createAirglowNoise`). Bilinear filtering blends the lattice's corners in two
dimensions; the texture's green, blue and alpha channels hold the red channel shifted by fixed
offsets, which are the neighboring corners in the third and fourth, so the same lookup returns
them too. It is used here with time as the fourth dimension, kept out of tanoise's rotation of
the lattice so that the noise repeats exactly every 64 units of it, where the time is wrapped.

Past the limb that is 24 lookups a pixel (6 samples a side, two octaves), only where the line
of sight meets the layer on the night side; on the disk, two. On an Apple M3 Max at
2560 × 1600 a view of the night side takes roughly 0.3 ms a frame longer than with the even
layer (the timings vary by about as much from run to run). `AIRGLOW_RED_SAMPLES` in
`common/atmosphere.glsl` is the thing to lower if a slower GPU needs it.

All the heights are stretched by `atmosphereHeightScale` with the rest of the air
(`airglowHalfLine` and `airglowFromAbove` in `common/atmosphere.glsl`).

The real glow is about 5 × 10⁻⁸ on the shaders' brightness scale, invisible beside anything
sunlit and only just visible to a dark-adapted eye. So it is drawn for the eye adapted to the
night side, in two ways (`airglowWeight`):

- **Only with nothing sunlit in view.** There is no airglow at all unless the night side is all
  of the globe the camera can see, which is when the camera is inside the Earth's shadow. It
  fades in from the edge of the shadow, where the terminator is on the limb, and is in full by
  0.63 Earth radii from the shadow's axis (`nightView()` in `earth.js`, which also sets the
  retina effect, from the same measure: that one is only in full on the axis). The shadow is
  as wide as the Earth, so how far round that is depends on the zoom: from the viewer's default
  distance (25 units) the airglow shows within 12° of the midnight side and is in full within
  7°; at the closest zoom (7 units), within 46° and 27°. Elsewhere the shaders skip the airglow,
  so it costs nothing there.
- **After sunset.** It is absent where the sun is up over the ground below, and rises smoothly
  to full over `airglowFadeAngle` past sunset. Along the limb, the lines fade out toward the
  sunward side rather than stopping.

The relative brightness of the three is a choice between the eye and the camera. By luminance,
the eye would get the sodium band at about a sixth of the green line and the red haze at a
twentieth or less: the green line alone, more or less. A camera is far more sensitive than the
eye to orange and red, and at the sodium layer's height it also catches the red end of the
hydroxyl glow, so long exposures from the ISS show an orange band several times brighter than
the green and a plain red haze above. The defaults are in between: the sodium band has about
half the green line's luminance and the red haze a tenth.

The shell draws the lines past the limb, where the line of sight crosses each layer twice; the
far crossing's light is dimmed by the air between, which matters for lines of sight that pass
low over the limb. The globe draws the layers seen from above, where the two thin ones are 1/34
as bright as their lines at the center of the disk and about 1/9 near its edge (the red: 1/16
and 1/6), so the two meet at the edge of the disk. On the night side this adds about 5/255 of
red and 3/255 of green to the darkest ocean, a dim amber that deepens toward the limb.

**`airglowHeight`** (`75` km). Height of the green layer's peak, before `atmosphereHeightScale`
stretches it. The real layer is at 97 km, which on the stretched air puts the line some 40 km
(scaled) clear of the top of the visible limb glow; at `75` it sits just above it, with a thin
dark gap between. Below about `65` the line runs into the glow. Keep it under `84`, so the
layer stays inside the top of the atmosphere the shell is sized for.

**`airglowFadeAngle`** (`20`°). How far the sun has to be below the horizon over the ground for
the airglow above it to be at full strength; it fades in smoothly from sunset to this angle. `5`
ends the lines about where the city lights come in, sharply; larger values fade them out more
gradually along the limb toward the day side. It applies to all three layers.

**`airglowBrightness`** (`0.02`). Brightness of the green line where it is brightest, seen
edge-on (linear, before the exposure). `0.02` is about 35–45/255 in green: visible against the
black sky without competing with the city lights or the twilight band. `0` turns the green line
off (the other two have their own).

**`airglowColor`** (`'#7cff00'`). The color of the 557.7 nm line is outside what a display can
show; this is the nearest color it can (the line's chromaticity desaturated toward white just
far enough to fit sRGB). The other two colors are made the same way.

**`airglowSodiumHeight`** (`63` km). Height of the sodium layer's peak. The real layer is 7 km
under the green one; 12 km makes the amber band more distinct from the green line. Much closer
and the two merge into one yellow line.

**`airglowSodiumBrightness`** (`0.022`). Brightness of the sodium band where it is brightest, on
the same scale as `airglowBrightness`. `0.006` is the eye's ratio to the green line (the band
all but disappears into the green line's lower edge); `0.05` and up is the camera's, a broad
orange band with a green fringe, as in ISS photographs. At the default distance the two lines
are a couple of pixels apart and read as one, so this also sets its color from there: green at
`0`, yellow-green at the default, gold above about `0.03`.

**`airglowSodiumColor`** (`'#ff8a00'`). The 589 nm sodium D lines, the amber of a low-pressure
sodium street lamp.

**`airglowRedHeight`** (`190` km). Height of the red layer's peak. The real one is near 250 km,
2.5 times the green layer's height; the default keeps that proportion with `airglowHeight`.

**`airglowRedBrightness`** (`0.008`). Brightness of the red haze where it is brightest (0.6
scale heights below its peak), about 25/255 in red. `0` turns it off; `0.02` is nearer what a
long exposure shows.

**`airglowRedColor`** (`'#ff0045'`). The 630 nm oxygen line, a slightly crimson red.

**`airglowRedStructure`** (`1`). How patchy the red haze is. `0` is the even layer, at exactly
`airglowRedBrightness`; at `1` the patches mostly run from under half that to over twice it
(and the layer is somewhat brighter on average), and its height varies with them. Above `1`
the contrast goes on rising.

**`airglowRedArcs`** (`2`). How much brighter the two equatorial arcs are than the layer around
them at their strongest (the layer there is 1 + this times as bright). The real ones are 2 to 5
times. `0` leaves the patches alone.

**`airglowRedChangeTime`** (`40` minutes). Simulation time the patches take to change into
different ones; their finer detail changes 2.5 times as fast. At the real rate nothing moves
visibly, as in life (what moves in footage from the ISS is the station). With the simulation
sped up the haze slowly shifts; lower this for more motion. The pattern depends only on the
date, so it is the same whenever the simulation comes back to the same time.

### Clouds

**`cloudBrightness`** (`1.0`). Scales the reflectance read from the cloud texture.

**`cloudShadowHeight`** (`30` km), **`cloudRelief`** (`0.6`). Unchanged: the height field the
shadows are cast from (exaggerated from the real 12 km so shadows are visible at globe scale)
and the slope shading of cloud tops.

**`cloudShadowAmbient`** (`0.3`). Direct sunlight a cloud top shaded by another cloud still
gets, scattered to it by the cloud around it; it always gets the skylight on top of that.
`0` leaves shadowed cloud lit by the sky alone (blue-grey, as in geostationary imagery near
the terminator); `1` switches cloud-on-cloud shadows off.

The old `cloudTwilightTint` is gone: cloud tops near the terminator redden because the
direct beam has crossed a long path of air, by exactly the amount `rayleighDepth` and
`ozoneDepth` give, and keep blue in their shadows from the skylight.

**`nightCloudLight`** (`0.02`). Brightness of cloud on the night side (moonlight, airglow,
city light scattered up), as a fraction of its daytime reflectance; it is tinted faintly
blue. The city lights in the Black Marble are on the same scale, so `0.02` keeps thick cloud
just visible against the dark ocean without competing with the lights.

### The observer: twilight and the night side

The light on the ground is physical: it falls with the cosine of the sun's elevation, the
direct beam reddens and fades through the last 10° before the terminator, and the twilight sky
lights the first few degrees after it. Shown with one exposure that is a black band either side
of the terminator: the ground there gets under 1% of the noon light, while the city lights
only show once it is properly dark. A person in orbit sees detail there, because the eye
adapts locally to the light around what it is looking at (lightness constancy: you see detail
in a dusk landscape and in the bright sky above it at once).

The Earth shader models this with a gain on the light the surface and clouds reflect, worked
out from the illumination `E` falling on the ground (direct sun and sky, as a fraction of the
overhead sun's; cloud shadows don't count, since the eye doesn't adapt to them):

```
gain        = max(((adaptationKnee + A) / (E + A)) ^ twilightAdaptation, 1)
nightWeight = 1 / (1 + (E / A)^2)                    A = nightAdaptationLevel
```

The night texture's dark ground (black sea, dark land, the ice sheets) and night-side cloud are
drawn with `nightWeight`. Its city lights are not: they switch on by the sun's elevation (see
`cityLightsOnAngle` below). The air's own light is
not adapted, so the haze and the limb glow stay exactly as the physics gives them and still meet
at the edge of the disk. Nor is the sun glint: it is an image of the sun itself, which the eye
does not adapt to. (With the gain on it, the glint over the last few degrees before the
terminator was brightened ten times or more, into a clipped orange blob.)

With the defaults, a cloud's displayed brightness and the night lights across the terminator
(sun elevation in degrees; 8-bit sRGB values of the luminance of a cloud with reflectance 0.7,
leaving out the air in front of it; `python scripts/atmosphere_prototype.py twilight` prints
this table):

| sun elevation | 30° | 10° | 3° | 0° | −2° | −3° | −4° | −6° |
|---|---|---|---|---|---|---|---|---|
| one exposure (`twilightAdaptation: 0`) | 166 | 92 | 43 | 16 | 4 | 2 | 1 | 0 |
| default (`0.8`) | 166 | 130 | 113 | 93 | 68 | 52 | 36 | 12 |
| gain | 1 | 2.1 | 6.8 | 21 | 49 | 67 | 81 | 93 |
| night ground | 0 | 0 | 0 | 3% | 37% | 75% | 94% | 100% |

**`twilightAdaptation`** (`0.8`). How far dim ground near the terminator is brightened: `0`
is a single fixed exposure (the physical falloff, black around the terminator), `1` shows
everything as in full daylight down to `nightAdaptationLevel`, which is close to the original
shader, which drew the day side at full brightness to the terminator. With `0.8` the clouds
stay visible to about 5° past the terminator, where the night side has come up. `0.6` gives
a darker twilight band; `0.4` a more photographic look.

**`adaptationKnee`** (`0.3`). The illumination above which the eye doesn't adapt, so the
sunlit disk is exactly as the physics gives it. `0.3` is the sun about 20° up. Raise it toward
`1` to flatten the brightness falloff across the whole day side (more like a processed EPIC
frame); lower it to confine the effect to the terminator.

**`nightAdaptationLevel`** (`1e-3`). The illumination at which the view is half day-adapted
and half night-adapted: the night texture's dark ground is at half brightness here (the sun
about 2.5° below the horizon with the defaults), full well below it, invisible in daylight. It
also caps the gain, at `((knee + A) / A) ^ twilightAdaptation` (96 with the defaults), so it
sets how far into twilight the clouds stay visible. `3e-3` brings the ground in at about −1°,
right behind the terminator; `3e-4` holds it back to about −4° and lets the twilit clouds go a
little further.

### City lights

The Black Marble is the ground at night with the city lights on top of it, and the shader takes
them apart (`common/cityLights.glsl`): the ground is never brighter than the ice sheets
(luminance about 0.033), so everything above 0.04 is counted as light. The ground fades in with
the eye's adaptation, as above; the lights instead switch on and off like street lights, town
by town.

The towns are found ahead of time by `scripts/make_city_light_blobs.py`, which groups the
lights in the 8192-wide night texture into blobs on a 2048 x 1024 grid (about 20 km a texel):
it floods the lit texels from the brightest down, starting a blob at each peak, and keeps two
blobs apart where they meet only if the dip between them is under half the dimmer one's peak,
so neighbouring towns stay separate while a city and its suburbs are one. There are about
13,000, from single villages to metropolitan areas such as New York, the Nile delta or the Pearl
River Delta. `static/CityLightBlobs_2048x1024.webp` holds, for each texel, the low bytes of the
column and row of its blob's center (lossless, as the bytes must arrive exactly; 111 KiB, and
4 MB on the GPU as two channels). It loads in the background after the globe appears, like the
clouds; until it has, the lights switch along the line where the sun is at
`cityLightsOnAngle` instead. Rerun the script after changing the night texture or
`NIGHT_GROUND_LEVEL`.

**`cityLightsOnAngle`** (`2`°). The sun's elevation below which the lights are on, judged over
the center of each town: a town's lights, and their glow under cloud, come on all at once (a
step, not a fade) when the sun over its center sinks below this, a little before sunset, and go
off when it climbs back past it, a little after sunrise. The sun moves a degree in about 4
minutes, so the edge of the lit area advances town by town, a ragged line rather than one
beside the terminator. `0` switches them at sunset; negative values hold them back into
twilight.

**`cityLightTwinkle`** (`1`). How much the lights' brightness wavers while they are on: two
octaves of the same tanoise as the red airglow, fixed to the ground, in which regions several
hundred km across brighten and dim together and neighbouring cities waver apart. The noise is
the logarithm of the brightness, so they brighten as much as they dim; at `1` they mostly stay
within about 0.7 to 1.4 times the texture's brightness. `0` holds them steady.

**`cityLightTwinkleTime`** (`3` s). How long the regional pattern takes to change into a
different one; the city-sized detail changes three times as fast. It runs on real time, not the
simulation clock, so it doesn't race when the clock is sped up.

**`cityLightSpread`** (`12` km). Unchanged: the blur of lights under cloud, now made from the
lights alone, without the dark ground (which is even enough that its own glow would be about
itself).

The old `dayColor`, `twilightColor` and the 18° "twilight" that kept the day texture lit past
the terminator are gone, and so is `nightFadeAngle`: the dark ground now fades in by how dark
the ground is, not by a fixed angle, and the city lights switch at `cityLightsOnAngle`.

### Sea surface

**`windSpeed`** (`5` m/s). Sets the spread of wave slopes in the Cox & Munk glint; calmer
seas give a smaller, sharper glint. It also sets how the waves shade each other as the sun
gets low (Smith shadowing), which fades the glint out over the last few degrees before the
terminator; calmer seas keep it bright a little closer to the terminator.

**`glintBrightness`** (`0.75`). Scales the glint. The glint is a mirror image of the sun, so
it now takes the color of the direct beam at that point (red near the terminator) and is
then seen through the air on the way up, like everything else. Its brightest part rolls off
softly like a saturating sensor (`glintMax` in the shader), since the real glint is many
times brighter than any cloud. It is not brightened by the observer's twilight gain (see
above), so near the terminator it fades to a faint golden streak.

### Sea ice

`seaIceColor`, `seaIceFloeThreshold`, `seaIceFloeSize`: unchanged. The ice is an albedo like
the rest of the ground and gets the same lighting.

## Tone mapping

`viewer.js` uses `THREE.LinearToneMapping` with exposure 1.3. The scene is now in consistent
radiance units, so switching to `THREE.ACESFilmicToneMapping` (exposure around 1.0-1.2)
works and will keep the sunward limb and the glint from clipping to flat white, at the cost
of a slightly lower-contrast disk. Either is fine; the colors above were checked with the
linear setting.

## Recipes

- **More, whiter haze over the whole disk** (hazier, more like a wide-angle ISS photo):
  `mieDepth: 0.15`.
- **A softer, paler disk** (less saturated ocean and limb): `mieDepth: 0.08`,
  `rayleighDepth: [0.051, 0.099, 0.238]`.
- **A dimmer, bluer rim at the limb**: `multipleScattering: 1`. A thicker one:
  `atmosphereHeightScale: 5`.
- **The twilight band too bright or too dark**: `twilightAdaptation` (`0.6` darker, `1`
  brighter). For the original shader's fully lit day side, `twilightAdaptation: 1,
  adaptationKnee: 1`.
- **The terminator too hard**: `skylight: 1.5` lifts the last few degrees; the width of the
  reddening is set by the air (`rayleighDepth`), not by a parameter.
- **City lights switching on too late or too early**: `cityLightsOnAngle` (larger = sooner).
  For the dark night side coming in too late or too early: `nightAdaptationLevel` (larger =
  sooner).
- **The city lights' twinkle too strong or too busy**: `cityLightTwinkle: 0.5`, or a longer
  `cityLightTwinkleTime`; `cityLightTwinkle: 0` turns it off.
- **Clouds on the night side too faint**: `nightCloudLight: 0.05` (a moonlit look).
- **The airglow too strong or a distraction**: halve `airglowBrightness`,
  `airglowSodiumBrightness` and `airglowRedBrightness`, or set all three to `0` to turn it
  off. The green line too close to the limb glow, or too far above it: `airglowHeight` (and
  move `airglowSodiumHeight` with it). Ending too abruptly toward the day side: a larger
  `airglowFadeAngle`.
- **The airglow showing from further round toward the day side, or less far**: the range in
  `nightView()` in `earth.js` (`smoothstep(disc, 0, 60)`; `disc` is 0 at the edge of the
  Earth's shadow and 100 on its axis).
- **Only the green line, as before**: `airglowSodiumBrightness: 0, airglowRedBrightness: 0`.
- **An even red haze**: `airglowRedStructure: 0, airglowRedArcs: 0`.
- **The airglow as an ISS long exposure shows it** (a wide orange band with a green fringe
  and a plain red haze): `airglowSodiumBrightness: 0.05, airglowRedBrightness: 0.02`.
- **Cloud shadows too dark**: `cloudShadowAmbient: 0.5` or `skylight: 1.5`.
- **Everything too dark or too bright**: `renderer.toneMappingExposure`.

## Performance

Nearly all of the Earth shader's extra cost over the old haze is `scatterAlong`. For each of
its samples it looks up the air back toward the camera and toward the sun in the table of air
columns, and takes two per-color exponentials (the view and sun transmittances). Everything
else (lighting, clouds, sea ice) costs about what it did before. The table replaced a curve fit
of the Chapman function that cost a `pow`, an `exp` and a `sqrt` per profile per lookup, and
was within 6% rather than 0.1%. The camera is always outside the atmosphere, so no air column
is needed between it and the top of the air.

Frame times for the globe alone, zoomed in until it fills a 2560 × 1600 canvas, on an Apple M3
Max (Chrome, ANGLE on Metal):

| | ms per frame |
|---|---|
| old haze | 0.66 |
| this model with a curve fit for the Chapman function | 2.10 |
| this model with the table | 1.65 |
| the same with 6 samples (mobile devices) | 1.42 |

For mobile devices, which have slower GPUs and screens of up to 3 device pixels per CSS pixel:

- `renderPixelRatio()` in `earth.js` caps the pixel ratio `viewer.js` and `landing.js` render
  at to 2, which shades 2.25 times fewer pixels on a 3× screen.
- The globe takes 6 samples per line of sight instead of 8 (`ATMOSPHERE_SAMPLES`, set through
  the material's `defines`). With 4, the twilight haze where the terminator meets the limb
  breaks into bright and dark arcs.

Together these should bring a 3× phone to about what the old haze cost it at full resolution.
That estimate comes from the desktop GPU; the way to know is to measure on the slowest device
that matters, zoomed in with clouds on, against `main`:

- The Stats panel in `viewer.js` shows the frame rate.
- `EXT_disjoint_timer_query_webgl2` around `renderer.render` gives GPU time (Chrome and
  Android, not Safari), as does the GPU track of Chrome's Performance panel for an Android phone
  connected over USB.
- Without a device, Arm's Mali Offline Compiler reports cycles per fragment for the expanded
  GLSL.

SwiftShader (Chrome's CPU rasteriser) is no guide here: it filters textures in software, so the
table looks slower than the curve fit there, when on a GPU it is faster.

## Checking a change without the app

`scripts/atmosphere_prototype.py` is a numpy port of the model (the same functions, the same
table of air columns, the same sampling) that renders the globe with the repository's Blue
Marble textures and procedural clouds from a chosen camera and sun position, and prints or
saves linear and sRGB values. It is how the defaults above were chosen:

```
python scripts/atmosphere_prototype.py '{"mieDepth": 0.15}' out.png
python scripts/atmosphere_prototype.py '{"samples": 6}' mobile.png    # the mobile sample count
python scripts/atmosphere_prototype.py twilight                       # the table above
python scripts/chapman_check.py                                       # the table of air columns
```
