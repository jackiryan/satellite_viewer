/* satelliteSearch.js - the search bar of satellites.html, which is in the header on wider screens
 * and at the bottom of the screen on phones (see the "Satellite search" section of main.css)
 *
 * Finds satellites by name, or by NORAD catalog number, in every group, shown or not.
 * Satellite names are only listed in each group's entities file, so the first time the search
 * bar gets the focus it downloads all of them. That is a few MB for the big groups (Starlink,
 * Active, Debris), but the server lets the browser cache these files, so a group turned on
 * afterwards doesn't download its file again. Suggestions appear as the groups arrive.
 *
 * Picking a suggestion empties the search bar and dispatches a 'selectSatellite' event, handled
 * in viewer.js, which selects the satellite: it's added to the Satellites menu and the tooltip
 * follows it.
 */

// Same as the default material in satelliteGroupMap.js, used for groups without a baseColor
const defaultGroupColor = '#c4a484';

// How many suggestions to show at most
const maxSuggestions = 8;

// How well a satellite matches the search, best first
const MATCH_NORAD = 0;  // the search is its NORAD catalog number
const MATCH_EXACT = 1;
const MATCH_PREFIX = 2; // "iss" in ISS (ZARYA)
const MATCH_WORD = 3;   // "1007" in STARLINK-1007, "zarya" in ISS (ZARYA)
const MATCH_INSIDE = 4; // "007" in STARLINK-1007

// Sorts names with numbers in numeric order: STARLINK-1007 before STARLINK-1010
const collator = new Intl.Collator('en', { numeric: true });

const header = document.querySelector('header');
const searchRoot = document.getElementById('satellite-search');
const searchField = searchRoot.querySelector('.search-field');
const input = document.getElementById('search-input');
const clearButton = document.getElementById('search-clear');
const panel = document.getElementById('search-panel');
const resultList = document.getElementById('search-results');
const statusLine = document.getElementById('search-status');

// Every satellite of every group that has loaded, as { name, key, noradId, satId, group }
const satellites = [];
let loading = null;
let loadFailed = false;
// groupsTotal is 0 until index.json has loaded; groupsDone includes groups that failed to load
let groupsTotal = 0;
let groupsDone = 0;

// The suggestions shown, as returned by search, and the one Enter would pick
let suggestions = [];
let matchCount = 0;
let activeIndex = -1;


export function initSatelliteSearch() {
    input.disabled = false;
    input.addEventListener('focus', onFocus);
    input.addEventListener('blur', () => setPanelOpen(false));
    input.addEventListener('input', onInput);
    input.addEventListener('keydown', onKeyDown);

    // Keep the focus where it is when a suggestion or the clear button is pressed: otherwise
    // the input's blur would close the list before the click arrives
    panel.addEventListener('mousedown', (e) => e.preventDefault());
    clearButton.addEventListener('mousedown', (e) => e.preventDefault());

    resultList.addEventListener('click', (e) => {
        const option = e.target.closest('.search-option');
        if (option) {
            choose(suggestions[option.dataset.index]);
        }
    });
    resultList.addEventListener('mousemove', (e) => {
        const option = e.target.closest('.search-option');
        if (option) {
            setActive(Number(option.dataset.index));
        }
    });
    clearButton.addEventListener('click', () => setQuery(''));

    followKeyboard();
}

/* Loading */
function loadSatellites() {
    if (loading === null) {
        loadFailed = false;
        loading = (async () => {
            const response = await fetch('./groups/index.json');
            const indexDb = await response.json();
            const groups = Object.entries(indexDb);
            groupsTotal = groups.length;
            await Promise.all(groups.map(([name, group], order) => loadGroup(name, group, order)));
        })().catch((error) => {
            console.error('Unable to load the satellite groups for searching:', error);
            // try again the next time the search bar gets the focus
            loading = null;
            loadFailed = true;
            refresh();
        });
    }
    return loading;
}

async function loadGroup(name, groupInfo, order) {
    const group = {
        name,
        url: groupInfo.entities,
        color: groupInfo.baseColor ?? defaultGroupColor,
        // the group's place in index.json, and in the header
        order
    };
    try {
        const response = await fetch(group.url);
        if (!response.ok) {
            throw new Error(`Network response was not ok: ${response.statusText}`);
        }
        const groupDb = await response.json();
        // The satellites are in the same order in the group's mesh (satelliteGroupMap.js) and
        // worker (satelliteWorker.js), so a satellite's place in this list is its id there
        Object.entries(groupDb.entities).forEach(([satName, attribs], satId) => {
            satellites.push({
                name: satName,
                key: compact(satName),
                noradId: String(attribs.noradId),
                satId,
                group
            });
        });
    } catch (error) {
        console.error(`Unable to search the ${name} group:`, error);
    } finally {
        groupsDone++;
        refresh();
    }
}

/* Matching */

// Names are compared in lowercase without spaces or punctuation, so "starlink 1007",
// "Starlink-1007" and "starlink1007" all find STARLINK-1007
function compact(text) {
    return text.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function isAlphanumeric(code) {
    return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

// The index in name of character n of compact(name)
function nameIndex(name, n) {
    for (let i = 0; i < name.length; i++) {
        if (isAlphanumeric(name.charCodeAt(i)) && n-- === 0) {
            return i;
        }
    }
    return name.length;
}

function isWordStart(name, n) {
    const i = nameIndex(name, n);
    return i === 0 || !isAlphanumeric(name.charCodeAt(i - 1));
}

// Returns { satellite, rank, at }, where at is where the search is in satellite.key,
// or null if the satellite doesn't match
function matchSatellite(satellite, query) {
    if (satellite.noradId === query) {
        return { satellite, rank: MATCH_NORAD, at: -1 };
    }
    const key = satellite.key;
    const at = key.indexOf(query);
    if (at < 0) {
        return null;
    }
    if (at === 0) {
        return { satellite, rank: key.length === query.length ? MATCH_EXACT : MATCH_PREFIX, at };
    }
    for (let i = at; i >= 0; i = key.indexOf(query, i + 1)) {
        if (isWordStart(satellite.name, i)) {
            return { satellite, rank: MATCH_WORD, at: i };
        }
    }
    return { satellite, rank: MATCH_INSIDE, at };
}

// Better matches first, then by group in the order of index.json, which puts the catch-all
// Active and Debris groups last (so "iss" lists ISS (ZARYA), in Space Stations, before the
// station's modules, in Active), then shorter names (STARLINK-1008 before STARLINK-10080),
// then in alphabetical order
function compareMatches(a, b) {
    return a.rank - b.rank ||
        a.satellite.group.order - b.satellite.group.order ||
        a.satellite.name.length - b.satellite.name.length ||
        collator.compare(a.satellite.name, b.satellite.name);
}

// Returns the best few matches, best first, and how many satellites match in all
function search(text) {
    const query = compact(text);
    const best = [];
    let count = 0;
    if (query === '') {
        return { best, count };
    }
    for (const satellite of satellites) {
        const match = matchSatellite(satellite, query);
        if (match === null) {
            continue;
        }
        count++;
        if (best.length === maxSuggestions && compareMatches(match, best[best.length - 1]) >= 0) {
            continue;
        }
        let i = best.length;
        while (i > 0 && compareMatches(match, best[i - 1]) < 0) {
            i--;
        }
        best.splice(i, 0, match);
        if (best.length > maxSuggestions) {
            best.pop();
        }
    }
    return { best, count };
}

/* Suggestions */
function onFocus() {
    loadSatellites();
    // the keyboard may cover the bottom of the screen until the focus leaves again
    updateLayout();
    refresh();
}

function onInput() {
    clearButton.hidden = input.value === '';
    refresh();
}

function onKeyDown(e) {
    switch (e.key) {
        case 'ArrowDown':
        case 'ArrowUp':
            e.preventDefault();
            if (suggestions.length > 0) {
                const step = e.key === 'ArrowDown' ? 1 : -1;
                setActive((activeIndex + step + suggestions.length) % suggestions.length);
            }
            break;
        case 'Enter':
            e.preventDefault();
            if (suggestions.length > 0) {
                choose(suggestions[Math.max(activeIndex, 0)]);
            }
            break;
        case 'Escape':
            if (!panel.hidden) {
                setPanelOpen(false);
            } else {
                input.blur();
            }
            break;
    }
}

// Search again for what's in the search bar, and show the results
function refresh() {
    if (document.activeElement !== input) {
        return;
    }
    const { best, count } = search(input.value);
    suggestions = best;
    matchCount = count;
    activeIndex = suggestions.length > 0 ? 0 : -1;
    renderSuggestions();
    setPanelOpen(compact(input.value) !== '');
}

function renderSuggestions() {
    const query = compact(input.value);
    resultList.replaceChildren(...suggestions.map((match, i) => {
        const { satellite } = match;
        const option = document.createElement('li');
        option.id = `search-option-${i}`;
        option.className = 'search-option';
        option.setAttribute('role', 'option');
        option.setAttribute('aria-selected', String(i === activeIndex));
        option.dataset.index = i;
        option.title = `${satellite.name} · NORAD ${satellite.noradId} · ${satellite.group.name}`;

        // the color the satellite is drawn in, as in the Satellites menu
        const swatch = document.createElement('span');
        swatch.className = 'search-swatch';
        swatch.style.backgroundColor = satellite.group.color;

        const name = document.createElement('span');
        name.className = 'search-name';
        if (match.rank === MATCH_NORAD) {
            name.textContent = satellite.name;
        } else {
            // highlight the part that matches
            const start = nameIndex(satellite.name, match.at);
            const end = nameIndex(satellite.name, match.at + query.length - 1) + 1;
            const mark = document.createElement('mark');
            mark.textContent = satellite.name.slice(start, end);
            name.append(satellite.name.slice(0, start), mark, satellite.name.slice(end));
        }

        const group = document.createElement('span');
        group.className = 'search-group';
        group.textContent = satellite.group.name;

        option.append(swatch, name, group);
        return option;
    }));

    if (query === '') {
        statusLine.textContent = '';
    } else if (loadFailed) {
        statusLine.textContent = 'Unable to load satellites';
    } else if (groupsTotal === 0) {
        statusLine.textContent = 'Loading satellites…';
    } else if (groupsDone < groupsTotal) {
        statusLine.textContent = `Loading satellites… ${groupsDone} of ${groupsTotal} groups`;
    } else if (matchCount === 0) {
        statusLine.textContent = `No satellites match “${input.value.trim()}”`;
    } else if (matchCount > suggestions.length) {
        statusLine.textContent = `${suggestions.length} of ${matchCount.toLocaleString('en-US')} matches`;
    } else {
        statusLine.textContent = '';
    }
}

function setActive(index) {
    if (index === activeIndex) {
        return;
    }
    activeIndex = index;
    for (const option of resultList.children) {
        option.setAttribute('aria-selected', String(Number(option.dataset.index) === index));
    }
    resultList.children[index].scrollIntoView({ block: 'nearest' });
    input.setAttribute('aria-activedescendant', `search-option-${index}`);
}

function setPanelOpen(open) {
    panel.hidden = !open;
    input.setAttribute('aria-expanded', String(open && suggestions.length > 0));
    if (open && activeIndex >= 0) {
        input.setAttribute('aria-activedescendant', `search-option-${activeIndex}`);
    } else {
        input.removeAttribute('aria-activedescendant');
    }
    if (open) {
        updateLayout();
    }
}

function setQuery(text) {
    input.value = text;
    clearButton.hidden = text === '';
    refresh();
}

function choose(match) {
    const { satellite } = match;
    // the satellite is listed in the Satellites menu, so leave the search bar ready for the next
    setQuery('');
    setPanelOpen(false);
    // gets the on-screen keyboard out of the way of the scene on phones
    input.blur();
    window.dispatchEvent(new CustomEvent('selectSatellite', {
        detail: { groupUrl: satellite.group.url, satId: satellite.satId }
    }));
}

/* Layout */

// On phones, the on-screen keyboard covers the bottom of the page without resizing it, which
// would hide the search bar. While the search bar has the focus, lift it above the keyboard.
// Also fit the suggestions in the room they open into: between the search bar and the header
// on phones, or between the header and the keyboard (or the bottom of the screen) when the
// search bar is in the header.
function updateLayout() {
    const viewport = window.visualViewport;
    let covered = 0;
    if (viewport && document.activeElement === input) {
        covered = document.documentElement.clientHeight - viewport.height - viewport.offsetTop;
    }
    covered = Math.max(0, Math.round(covered));
    searchRoot.style.setProperty('--keyboard-inset', `${covered}px`);

    const headerBottom = header.getBoundingClientRect().bottom;
    const inHeader = getComputedStyle(searchRoot).position !== 'fixed';
    const room = inHeader
        ? document.documentElement.clientHeight - covered - headerBottom
        : searchField.getBoundingClientRect().top - headerBottom;
    searchRoot.style.setProperty('--search-room', `${Math.floor(room)}px`);
}

function followKeyboard() {
    window.addEventListener('resize', updateLayout);
    window.visualViewport?.addEventListener('resize', updateLayout);
    window.visualViewport?.addEventListener('scroll', updateLayout);
    input.addEventListener('blur', updateLayout);
    updateLayout();
}
