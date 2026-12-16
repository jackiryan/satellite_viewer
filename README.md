# jackiepi.xyz: Personal website with 3D Satellite Viewer and more

This repository contains the code for [jackiepi.xyz](https://jackiepi.xyz/), my personal website where I am hosting a couple of demos showcasing a 3D satellite telemetry visualization using threeJS. While the code in this project is primarily intended for use in my own website, some components -- in particular the WebGL shaders -- may be useful to other developers. I primarily write data science code in Python and C++, so some of the JavaScript and CSS in this repo may appear idiosyncratic.

These are the primary components:
* **landing.html**: A landing page with a rotating globe in the left third of the page, links to other parts of the site, and a brief summary of who I am. Developers may find the way I keep the globe in the same part of the canvas regardless of window geometry interesting.
* **satellites.html**: The primary feature of this project, an interactive webapp showing all satellites in the SATCAT database provided by [space-track.org](https://www.space-track.org/) in real time. Additional controls in the drop down menu on the right side of the window (the downward pointing arrow below the clock) enable the user to adjust the simulation speed, enable/disable the starry sky background layer, and show or hide all groups of satellites in the scene. While every effort has been taken to ensure that satellite position calculations are up-to-date, my automated process can occasionally fail causing the computed position to diverge from actual positions. Always use true spacecraft telemetry when performing operations.
* **nightsky.html**: This is an extra webpage intended to showcase the unique way I am rendering the stars in this application. The page is set up in the style of a threejs example and allows the user to adjust physical parameters of the star mapping shader to get a sense of how the stars are being displayed in the scene. Hovering over (or tapping) the sky traces the constellation under the pointer and shows its name, and a dashed line marks the ecliptic. The constellation figures (drawn by Alan MacRobert for the IAU and Sky & Telescope), names and IAU boundaries come from [Stellarium](https://github.com/Stellarium/stellarium)'s modern_iau sky culture and the star positions from the [HYG database](https://github.com/astronexus/HYG-Database), both CC BY-SA 4.0; `scripts/make_constellation_data.py` builds `static/skybox/constellations.json` from them.
* **Earth and atmosphere shaders**: The globe is lit by a physically based model of sunlight passing through the atmosphere (Rayleigh and aerosol scattering, ozone absorption), which gives it its blue oceans, the white-blue haze toward the limb and the glow beyond it. [docs/atmosphere-shader.md](docs/atmosphere-shader.md) explains the model and every parameter that shapes the look.
* **Terrain horizon (skyview.html)**: The sky view hides whatever is behind the land around the observer, not just what is below a level horizon: satellites, the Sun, the Moon and the stars rise and set over the skyline. The skyline is worked out in the browser, in a Web Worker, from about 36 elevation tiles around the observer (`src/terrainHorizon.js` explains how; `npm test` runs its tests). The same tiles give a picture of the land below the skyline (`src/terrainPanorama.js`), which the ground is lit from: slopes facing the Sun, the shadows mountains cast, and far ridges fading into the haze. The tiles are the [Terrain Tiles](https://registry.opendata.aws/terrain-tiles/) open data set made by Mapzen and hosted by AWS, fetched directly from its public S3 bucket. Terrain Tiles contain 3DEP, SRTM and GMTED2010 data courtesy of the U.S. Geological Survey and ETOPO1 data courtesy of the U.S. National Oceanic and Atmospheric Administration, along with data from other providers, whose credits are listed in the data set's [attribution page](https://github.com/tilezen/joerd/blob/master/docs/attribution.md): ArcticDEM (DEMs created from DigitalGlobe, Inc., imagery and funded under National Science Foundation awards 1043681, 1559691, and 1542736); Australia © Commonwealth of Australia (Geoscience Australia) 2017; Austria © offene Daten Österreichs – Digitales Geländemodell (DGM) Österreich; Canada: contains information licensed under the Open Government Licence – Canada; Europe: produced using Copernicus data and information funded by the European Union - EU-DEM layers; Mexico: source INEGI, Continental relief, 2016; New Zealand: Copyright 2011 Crown copyright (c) Land Information New Zealand and the New Zealand Government (All rights reserved); Norway © Kartverket; United Kingdom © Environment Agency copyright and/or database right 2015. All rights reserved.
* **Look around with your phone (skyview.html)**: On phones and tablets, the button in the top corner of the sky view turns the view as the phone is turned, so the screen shows the sky behind it (`src/deviceLook.js`). Safari asks for leave to use the motion sensors first. Phone compasses find magnetic north, so the view is turned to true north by the magnetic declination where the observer stands, from the [World Magnetic Model](https://www.ncei.noaa.gov/products/world-magnetic-model) (WMM2025) of NOAA's National Centers for Environmental Information and the British Geological Survey (`src/magneticDeclination.js`). Where the compass is off, or the phone has none, dragging the sky sideways lines it up.
* **Pre-processing scripts**: Additional Python pre-processing scripts used to convert data from public databases into the format used by this project. GetStars.py and ImageGen.py are currently in a WIP state and not intended to be used by others.

## Installation
If you wish to install this project locally, first clone this repository, then run `npm install` from within the repository's top-level directory:
```bash
npm install
```

## Building & Running
### Prerequisite
This repository does not contain several .json files that are required for full functionality of the satellite viewing demo (satellites.html), but they can be generated automatically using the provided pre-processing script, tle_parser.py. Since the celestrak database no longer allows full catalog API queries, the process to obtain the latest TLEs for all on-orbit objects is more involved for the space-track API. First, you will need to register for an account on [space-track.org](https://www.space-track.org/) and store your credentials in an encrypted file on your device.

```bash
# OPTIONAL: Create a GPG key if you do not already have one, I prefer to not use a passphrase for this
# If you know what you're doing, you can use an existing key pair of course
gpg --batch --generate-key <<EOF
Key-Type: default
Key-Length: 3072
Subkey-Type: default
Subkey-Length: 3072
Name-Real: Space-Track API
Name-Email: spacetrack@localhost
Expire-Date: 0
%no-protection
%commit
EOF

echo "your_username
your_password" > spacetrack-creds.txt
gpg --encrypt --recipient spacetrack@localhost spacetrack-creds.txt
shred -u spacetrack-creds.txt
mv spacetrack-creds.gpg ~/.spacetrack-creds.gpg
```

### Performing Three Line Element (TLE) Queries Locally
This step is handled nightly by a script (not included in this repository) that gets initiated by a systemd timer on my VPS.

```bash
set -e

CREDS=$(gpg --quiet --decrypt ~/.spacetrack-creds.gpg)
# USER and PASS variables are retained in scope so best practice is to
# set the variables to a blank string after running these queries
USER=$(echo "$CREDS" | head -n1)
PASS=$(echo "$CREDS" | tail -n1)

trap 'USER=""; PASS=""; CREDS=""' EXIT
if [ -z "$USER" ] || [ -z "$PASS" ]; then
    echo "Error: Could not decrypt credentials"
    exit 1
fi

CATALOG=~/full_catalog.csv

wget --post-data="identity=$USER&password=$PASS" \
    --save-cookies cookies.txt \
    --keep-session-cookies \
    https://www.space-track.org/ajaxauth/login

wget --load-cookies cookies.txt \
    "https://www.space-track.org/basicspacedata/query/class/gp/decay_date/null-val/epoch/%3Enow-30/predicates/OBJECT_NAME,OBJECT_ID,NORAD_CAT_ID,OBJECT_TYPE,INCLINATION,MEAN_MOTION,TLE_LINE1,TLE_LINE2/orderby/norad_cat_id/format/csv" \
    -O "$CATALOG"
rm cookies.txt

scripts/tle_parser.py "$CATALOG" -w static/groups # In prod this is /var/www/jackiepi.xyz/html/groups/
```

### Dev Setup
This is a vite project, so to run the project locally, simply run the script `npm run dev` and your browser should automatically open a tab on [localhost:5173](http://localhost:5173/):
```bash
npm run dev
```
Note that because the satellite viewing application uses the Shared Array Buffer (SAB) feature of JavaScript to handle updating the satellite transformation matrices in a Web Worker, some settings have been added to the Vite config to add the required headers related to Cross Origin Opener Policy (COOP) and Cross Origin Embedder Policy (COEP). This may cause some simpler dev servers, like the live-server plugin for VsCode, to not be able to load the page on localhost.

### Building
This project is deployed to a Virtual Private Server (VPS) as fully-built artifact, rather than deployed to a serverless cloud provider like Vercel, so it is not guaranteed to work in a serverless context. I have a deploy script specific to my VPS that I run with `npm run deploy`. You'll need to fork this repo and make your own deployment system if you want to have your own version of the satellite viewer app.