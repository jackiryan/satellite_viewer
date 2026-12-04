/* buttonGroup.js - the Satellites menu, which drops down from the "Satellites" button in the
 * header (see the "Satellites menu" section of main.css). It lists the selected satellites, if
 * there are any, then has a button for each satellite group, which shows or hides the group.
 */
const buttonContainer = document.querySelector('.button-flex');

// The "Satellites" button and the menu it opens
const groupToggle = document.getElementById('group-toggle');
const groupCountBadge = document.getElementById('group-count');
const groupDrawer = document.getElementById('group-drawer');
const groupSummary = document.getElementById('group-summary');
const drawerBackdrop = document.getElementById('group-drawer-backdrop');
const drawerClose = document.getElementById('group-drawer-close');
const selectedSection = document.getElementById('selected-section');
const selectedList = document.getElementById('selected-list');

// Same as the default material in satelliteGroupMap.js, used for groups without a baseColor
const defaultGroupColor = '#c4a484';

// Sizes of the images in static/flags. Giving each <img> its size up front reserves its space,
// so the buttons don't shift sideways when the flags arrive (a layout shift that Lighthouse
// counts against the page). Flags not listed here get the most common size.
const flagSizes = {
    ca: [20, 10],
    cn: [20, 13],
    eu: [20, 13],
    gb: [20, 10],
    jp: [20, 13],
    lu: [20, 12],
    planet: [22, 22],
    ru: [20, 13],
    us: [20, 11]
};
const defaultFlagSize = [20, 13];

// The groups by entities url, for the colors of the selected satellites
const groupsByUrl = new Map();
let selectedCount = 0;


export async function populateButtonGroup(defaultGroups) {
    const baseUrl = window.location.origin;
    const dbUrl = `${baseUrl}/groups/index.json`;
    const response = await fetch(dbUrl);
    const satDb = await response.json();

    const buttonGroups = Object.keys(satDb).map(key => {
        return {
            name: key,
            country: satDb[key].country ? satDb[key].country.toLowerCase() : null,
            entitiesUrl: satDb[key].entities,
            color: satDb[key].baseColor ?? defaultGroupColor,
            count: satDb[key].count
        };
    });

    populateButtons(buttonGroups, defaultGroups);
    initGroupDrawer();
}

function populateButtons(groups, defaultGroups) {
    const container = document.querySelector('.button-flex');

    groups.forEach(group => {
        groupsByUrl.set(group.entitiesUrl, group);

        const button = document.createElement('div');
        button.className = 'toggle-button off'; // Default to 'off' state
        button.dataset.entities = group.entitiesUrl;
        button.setAttribute('role', 'button');
        button.setAttribute('aria-pressed', 'false');
        button.tabIndex = 0;

        // The color the group's satellites are drawn in, so the menu doubles as a legend
        const swatch = document.createElement('span');
        swatch.className = 'group-swatch';
        swatch.style.backgroundColor = group.color;
        button.appendChild(swatch);

        if (group.country) {
            const flag = document.createElement('img');
            [flag.width, flag.height] = flagSizes[group.country] ?? defaultFlagSize;
            flag.src = `./flags/${group.country}.png`;
            flag.alt = `${group.country} flag`;
            button.appendChild(flag);
        }

        const name = document.createElement('span');
        name.className = 'group-name';
        name.textContent = group.name;
        button.appendChild(name);

        if (Number.isFinite(group.count)) {
            const count = document.createElement('span');
            count.className = 'group-count';
            count.textContent = group.count.toLocaleString('en-US');
            count.title = `${count.textContent} satellites`;
            button.appendChild(count);
        }

        button.addEventListener('click', () => toggleButtonState(button, group.entitiesUrl));
        button.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                toggleButtonState(button, group.entitiesUrl);
            }
        });

        container.appendChild(button);

        if (defaultGroups.has(group.name)) {
            toggleButtonState(button, group.entitiesUrl);
        }
    });
    updateCounts();
}

async function toggleButtonState(button, entitiesUrl) {
    setButtonState(button, !button.classList.contains('on'));

    if (button.classList.contains('on')) {
        const displayEvent = new CustomEvent('displayGroup', { detail: entitiesUrl });
        window.dispatchEvent(displayEvent);
    } else {
        const hideEvent = new CustomEvent('hideGroup', { detail: entitiesUrl });
        window.dispatchEvent(hideEvent);
    }
}

// Turn a group on, as clicking its button would, unless it is on already. Used to show a
// satellite picked in the search bar or the list of selected satellites.
export function showGroup(entitiesUrl) {
    for (const button of buttonContainer.children) {
        if (button.dataset.entities === entitiesUrl) {
            if (!button.classList.contains('on')) {
                toggleButtonState(button, entitiesUrl);
            }
            return;
        }
    }
}

export function setButtonState(button, state) {
    if (state) {
        button.classList.add('on');
        button.classList.remove('off');
    } else {
        button.classList.remove('on');
        button.classList.add('off');
    }
    button.setAttribute('aria-pressed', String(state));
    updateCounts();
}

// Show how many satellites are selected on the "Satellites" button, and that and how many
// groups are on at the top of the menu
function updateCounts() {
    const total = buttonContainer.querySelectorAll('.toggle-button').length;
    const shown = buttonContainer.querySelectorAll('.toggle-button.on').length;
    const groups = `${shown} of ${total} groups shown`;
    groupCountBadge.textContent = selectedCount > 0 ? String(selectedCount) : '';
    groupSummary.textContent = selectedCount > 0 ? `${selectedCount} selected · ${groups}` : groups;
    groupToggle.setAttribute('aria-label', `Satellites, ${selectedCount} selected, ${groups}`);
}

/* Selected satellites, listed at the top of the menu in the order they were selected (see
   "Selection" in satelliteGroupMap.js). Clicking one turns the camera to it and has the tooltip
   follow it again; its x deselects it. */
function renderSelected(satellites) {
    selectedSection.hidden = satellites.length === 0;
    selectedList.replaceChildren(...satellites.map(({ groupUrl, satId, name }) => {
        const group = groupsByUrl.get(groupUrl);
        const item = document.createElement('li');
        item.className = 'selected-item';

        const show = document.createElement('button');
        show.type = 'button';
        show.className = 'selected-show';
        show.title = group ? `${name} · ${group.name}` : name;
        show.addEventListener('click', () => {
            // out of the way of the camera turning to the satellite
            setGroupDrawerOpen(false);
            window.dispatchEvent(new CustomEvent('selectSatellite', { detail: { groupUrl, satId } }));
        });

        const swatch = document.createElement('span');
        swatch.className = 'group-swatch';
        swatch.style.backgroundColor = group?.color ?? defaultGroupColor;
        const label = document.createElement('span');
        label.className = 'selected-name';
        label.textContent = name;
        show.append(swatch, label);

        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'selected-remove';
        remove.setAttribute('aria-label', `Deselect ${name}`);
        remove.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" aria-hidden="true">' +
            '<path d="M4,4l8,8M12,4L4,12" /></svg>';
        remove.addEventListener('click', () => {
            const index = Array.prototype.indexOf.call(selectedList.children, item);
            window.dispatchEvent(new CustomEvent('deselectSatellite', { detail: { groupUrl, satId } }));
            // The list has been rebuilt without this satellite. Keep the focus in the menu, on
            // the next satellite's x, or the close button if there are none left.
            const next = selectedList.children[Math.min(index, selectedList.children.length - 1)];
            (next?.querySelector('.selected-remove') ?? drawerClose).focus();
        });

        item.append(show, remove);
        return item;
    }));
    selectedCount = satellites.length;
    updateCounts();
}

/* Satellites menu */
function isGroupDrawerOpen() {
    return groupDrawer.classList.contains('open');
}

function setGroupDrawerOpen(open) {
    if (open === isGroupDrawerOpen()) {
        return;
    }
    groupDrawer.classList.toggle('open', open);
    drawerBackdrop.classList.toggle('open', open);
    groupToggle.setAttribute('aria-expanded', String(open));

    if (open) {
        // lets viewer.js close the settings menu, which the menu's backdrop would cover
        window.dispatchEvent(new CustomEvent('groupDrawerOpened'));
    } else if (groupDrawer.contains(document.activeElement)) {
        // the menu is about to become invisible, so don't leave keyboard focus in it
        groupToggle.focus();
    }
}

function initGroupDrawer() {
    groupToggle.disabled = false;
    groupToggle.addEventListener('click', () => setGroupDrawerOpen(!isGroupDrawerOpen()));
    drawerBackdrop.addEventListener('click', () => setGroupDrawerOpen(false));
    drawerClose.addEventListener('click', () => setGroupDrawerOpen(false));
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            setGroupDrawerOpen(false);
        }
    });
    // Close the menu when the focus leaves it, such as for the search bar beside it in the
    // header, whose suggestions would open under the menu's backdrop
    document.addEventListener('focusin', (e) => {
        if (e.target !== groupToggle && !groupDrawer.contains(e.target)) {
            setGroupDrawerOpen(false);
        }
    });
    window.addEventListener('selectionChanged', (e) => renderSelected(e.detail));
}
