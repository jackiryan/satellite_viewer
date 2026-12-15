/* drawer.js - the menus that drop down from a button in the header: the Satellites menu
 * (buttonGroup.js) and the sky view's Location menu (locationPicker.js), which open and close
 * the same way (see the "Satellites menu" section of main.css). A menu closes with its x, a
 * click on its backdrop, Escape, or when the focus leaves it.
 */

/* toggle        the button in the header that opens the menu (the caller listens for its clicks)
 * drawer        the menu
 * backdrop      the element behind it that covers the rest of the page
 * closeButton   the menu's x
 * openedEvent   the name of an event dispatched on the window whenever the menu opens, which
 *               lets the page close the settings menu, which the backdrop would cover
 * onOpen(), onClose()   optional: called as the menu opens and closes
 * Returns { isOpen(), setOpen(open) }. */
export function initDrawer({ toggle, drawer, backdrop, closeButton, openedEvent, onOpen, onClose }) {
    function isOpen() {
        return drawer.classList.contains('open');
    }

    function setOpen(open) {
        if (open === isOpen()) {
            return;
        }
        drawer.classList.toggle('open', open);
        backdrop.classList.toggle('open', open);
        toggle.setAttribute('aria-expanded', String(open));

        if (open) {
            onOpen?.();
            window.dispatchEvent(new CustomEvent(openedEvent));
        } else {
            onClose?.();
            if (drawer.contains(document.activeElement)) {
                // the menu is about to become invisible, so don't leave keyboard focus in it
                toggle.focus();
            }
        }
    }

    backdrop.addEventListener('click', () => setOpen(false));
    closeButton.addEventListener('click', () => setOpen(false));
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            setOpen(false);
        }
    });
    // Close the menu when the focus leaves it, such as for the search bar beside it in the
    // header, whose suggestions would open under the menu's backdrop, or for the other menu's
    // button
    document.addEventListener('focusin', (e) => {
        if (e.target !== toggle && !drawer.contains(e.target)) {
            setOpen(false);
        }
    });

    return { isOpen, setOpen };
}
