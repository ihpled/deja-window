import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import { Extension, gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as QuickSettings from 'resource:///org/gnome/shell/ui/quickSettings.js';
import { DejaWindowMenu } from './windowMenu.js';

const DEBUG = false;

function debug(...args) {
    if (DEBUG) console.log(...args);
}

// Flags used when snapshotting a window on explicit user request (the "save
// current window state" button in prefs): unlike an automatic save, every field
// is written regardless of the rule's restore_* flags, so the pinned state is
// complete if those flags are turned on later. Restore still only applies the
// fields whose flag is enabled.
const CAPTURE_ALL_FLAGS = {
    restore_size: true,
    restore_pos: true,
    restore_maximized: true,
    restore_workspace: true,
    restore_minimized: true,
    restore_above: true,
    restore_sticky: true
};

// Meta.Window.maximize()/unmaximize() took a maximize-direction flags argument
// up to GNOME 48 and take none from GNOME 49 on, where that Meta enum is gone —
// so it must never be named here, only its numeric value (horizontal | vertical).
// Which form to use is decided per call from the method's arity, since a single
// zip serves the whole 46–50 range declared in metadata.json.
const MAXIMIZE_BOTH = 3;

function maximizeArgs(method) {
    return typeof method === 'function' && method.length > 0 ? [MAXIMIZE_BOTH] : [];
}

// Returns true only when the window is fully maximized (both axes).
// Half-tiled windows only set maximized_vertically, so checking || would treat
// them as maximized and drop their tiled size and position.
function isFullyMaximized(window) {
    if (typeof window.is_maximized === 'function') return window.is_maximized();
    return Boolean(window.maximized_horizontally && window.maximized_vertically);
}

// Flat fields written directly onto savedStates[identity] before states were
// partitioned per monitor layout. Kept for single-monitor fallback and cleaned
// up once the single-monitor layout migrates.
const LEGACY_STATE_KEYS = [
    'x', 'y', 'width', 'height', 'monitor',
    'maximized', 'workspace', 'minimized', 'above', 'sticky',
];

// Brief window (microseconds) after a monitor plug/unplug during which Mutter's
// automatic window relocations/coordinate shifts must not overwrite saved states.
const MONITOR_CHANGE_GRACE_US = 1500 * 1000;

const PLACEHOLDER_SERIALS = new Set(['', '0', '0x00000000', 'unknown', 'none', 'n/a']);

function isRealSerial(serial) {
    if (!serial) return false;
    const normalized = serial.trim().toLowerCase();
    return !PLACEHOLDER_SERIALS.has(normalized) && !/^0x0+$/.test(normalized) && !/^0+$/.test(normalized);
}

// Builds a stable identifier for a physical monitor. When a real EDID serial is
// present alongside vendor/product, prefer that over the connector name so
// replugging into another port (e.g. USB-C/MST docks where DP-3/DP-4 renumber)
// resolves to the same monitor. Built-in panels and displays without a real
// serial fall back to connector + EDID model.
function buildPhysicalMonitorId(connector, vendor, product, serial, forceConnector = false) {
    const conn = (connector || '').trim();
    const vend = (vendor || '').trim();
    const prod = (product || '').trim();
    const ser = (serial || '').trim();

    if (!forceConnector && vend && prod && isRealSerial(ser)) {
        return `${vend}|${prod}|${ser}`;
    }

    const parts = [conn, vend, prod].filter(Boolean);
    return parts.length > 0 ? parts.join('|') : 'unknown';
}

// Maps Mutter's volatile logical monitor indices to stable hardware IDs and
// computes an order-independent key for the whole active monitor set.
function buildMonitorInfo(entries) {
    if (!entries || entries.length === 0) return null;

    const initialIds = new Map();
    const idCounts = new Map();
    for (const entry of entries) {
        for (const pm of entry.monitors) {
            const id = buildPhysicalMonitorId(pm.connector, pm.vendor, pm.product, pm.serial, false);
            initialIds.set(pm, id);
            idCounts.set(id, (idCounts.get(id) || 0) + 1);
        }
    }

    // Disambiguate any two connected monitors that report the exact same EDID
    // serial by including their connector name.
    const indexToId = new Map();
    const idToIndex = new Map();
    for (const entry of entries) {
        const physIds = entry.monitors.map(pm => {
            const id = initialIds.get(pm);
            return idCounts.get(id) > 1
                ? buildPhysicalMonitorId(pm.connector, pm.vendor, pm.product, pm.serial, true)
                : id;
        });
        physIds.sort();
        const logicalId = physIds.join('+');
        indexToId.set(entry.index, logicalId);
        idToIndex.set(logicalId, entry.index);
    }

    if (indexToId.size === 0) return null;

    const layoutKey = [...indexToId.values()].sort().join('||');
    return {
        layoutKey,
        indexToId,
        idToIndex,
        nMonitors: indexToId.size,
    };
}

/**
 * DejaWindowExtension Class
 * The main class for the "Deja Window" extension.
 * This extension allows users to manage the size, position, and maximized state
 * of application windows. It supports:
 * - Saving and restoring window dimensions and position per WM_CLASS.
 * - Restoring maximized state.
 * - Restoring workspace (desktop).
 * - Restoring minimized state.
 * - Restoring always on top state.
 * - Restoring always on visible workspace (sticky) state.
 * - Regex-based matching for WM_CLASS.
 * - Automatic centering of windows if no saved state exists.
 * - Live monitoring of window creation and geometry changes.
 * - Refactored to use connectObject/disconnectObject for cleaner signal management.
 */
export default class DejaWindowExtension extends Extension {
    enable() {
        // Initialize settings from schema
        this._settings = this.getSettings();

        // Map<Window, { timeoutId: number, wsTimeoutId: number, isRestoreApplied: boolean, actors: Meta.WindowActor[] }>
        this._handles = new Map();

        // Monitor topology tracking: maps Mutter's volatile logical monitor indices
        // to stable physical monitor IDs and keys saved states per monitor setup.
        this._monitorInfo = null;
        this._monitorCancellable = null;
        this._monitorsChangedUntil = 0;
        this._refreshMonitorInfo();
        Main.layoutManager.connectObject('monitors-changed', () => {
            this._monitorsChangedUntil = GLib.get_monotonic_time() + MONITOR_CHANGE_GRACE_US;
            this._refreshMonitorInfo();
        }, this);

        // Cache for configurations to avoid parsing JSON on every window creation
        this._configs = [];
        this._globalDefaults = {};
        this._updateConfigs();
        this._updateGlobalDefaults();

        // Logical bypass switch (top bar indicator menu): when false, the
        // extension stays enabled but all tracking/restore/save is a no-op.
        this._functionalityEnabled = this._settings.get_boolean('functionality-enabled');
        this._settings.connectObject('changed::functionality-enabled', () => {
            this._functionalityEnabled = this._settings.get_boolean('functionality-enabled');
            if (this._functionalityEnabled) {
                // Windows opened while bypassed were never adopted; pick them up now.
                this._adoptUnmanagedWindows();
            }
        }, this);

        // Listen for config changes using connectObject. As with Global Defaults
        // below, a config change (e.g. rules added via the prefs Import feature)
        // can newly qualify already-open windows, so adopt those too instead of
        // only applying to windows opened from now on.
        this._settings.connectObject('changed::window-app-configs', () => {
            this._updateConfigs();
            this._adoptUnmanagedWindows();
        }, this);

        // Listen for Global Defaults changes. Unlike window-app-configs, a defaults
        // change can newly qualify already-open windows that were previously
        // unmanaged, so also adopt those instead of waiting for a reload.
        this._settings.connectObject('changed::window-global-defaults', () => {
            this._updateGlobalDefaults();
            this._adoptUnmanagedWindows();
        }, this);

        // One-shot "save current window state" requests coming from prefs.js
        // (separate process, no access to Meta windows). See _handleCaptureRequest.
        this._settings.connectObject('changed::capture-state-request', () => {
            this._handleCaptureRequest();
        }, this);

        // One-shot "restore all windows" requests from prefs.js (its button) and
        // the keyboard shortcut for the same action. See restoreAllWindows.
        this._settings.connectObject('changed::restore-all-request', () => {
            if (!this._settings.get_string('restore-all-request')) return;
            this._settings.set_string('restore-all-request', '');
            this.restoreAllWindows();
        }, this);
        Main.wm.addKeybinding('restore-all-shortcut', this._settings,
            Meta.KeyBindingFlags.NONE, Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
            () => this.restoreAllWindows());

        // Top bar indicator, shown/hidden per the show-indicator preference
        this._indicator = null;
        this._settings.connectObject('changed::show-indicator', () => {
            this._updateIndicator();
        }, this);
        this._updateIndicator();

        // GNOME Quick Settings toggle, shown/hidden per the show-quick-settings preference
        this._quickSettingsIndicator = null;
        this._settings.connectObject('changed::show-quick-settings', () => {
            this._updateQuickSettings();
        }, this);
        this._updateQuickSettings();

        // Subscribe to the global 'window-created' event to detect new windows using connectObject
        global.display.connectObject('window-created', (display, window) => {
            this._onWindowCreated(window);
        }, this);

        // Handle already existing windows (Crucial for X11 and reload)
        // We use an idle callback to ensure the loop starts after full initialization.
        // The id is kept so disable() can drop the source if it never got to run.
        // Locking the session disables the extension and unlocking enables it again (metadata.json
        // declares no 'unlock-dialog' session mode), so this walk also runs on every unlock. Restoring
        // windows that are already placed is wrong there: it re-applies maximized/workspace state and,
        // since Mutter's make_above()/unmake_above() raise the window, pulls the app to the front of
        // the stack. After a lock the still-open windows are re-adopted for saving only.
        const adoptWithoutRestore = this._disabledByLock === true;
        this._disabledByLock = false;

        this._adoptIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._adoptIdleId = 0;
            // Meta.TabList.NORMAL includes standard managed windows (filters out O-R windows usually)
            const windows = global.display.get_tab_list(Meta.TabList.NORMAL, null);
            // Read by _setupListeners for the windows adopted in this loop only.
            this._adoptWithoutRestore = adoptWithoutRestore;
            for (const window of windows) {
                this._onWindowCreated(window);
            }
            this._adoptWithoutRestore = false;
            return GLib.SOURCE_REMOVE;
        });

        // Initialize probes map
        this._probes = new Map();

        // Defer restores that arrive while the Activities overview is visible
        // (e.g. autostart apps at login) until the overview finishes hiding.
        this._overviewHiddenId = Main.overview.connect('hidden', () => {
            this._flushDeferredRestores();
        });

        // "Deja Window" submenu injected into GNOME's window (title bar) menu,
        // enabled/disabled live via the show-window-menu preference.
        this._windowMenu = null;
        this._settings.connectObject('changed::show-window-menu', () => {
            this._updateWindowMenu();
        }, this);
        this._updateWindowMenu();
    }

    disable() {
        // A session lock switches GNOME to the 'unlock-dialog' session mode, which metadata.json does
        // not declare, so the extension is disabled here and enabled again on unlock. Remember it, so
        // the adopt walk in the next enable() re-tracks the still-open windows without restoring them.
        this._disabledByLock = Main.sessionMode.currentMode === 'unlock-dialog';

        // Drop the adopt-existing-windows idle source if it is still pending
        if (this._adoptIdleId) {
            GLib.source_remove(this._adoptIdleId);
            this._adoptIdleId = 0;
        }

        if (this._overviewHiddenId) {
            Main.overview.disconnect(this._overviewHiddenId);
            this._overviewHiddenId = 0;
        }

        if (this._windowMenu) {
            this._windowMenu.disable();
            this._windowMenu = null;
        }

        Main.wm.removeKeybinding('restore-all-shortcut');

        // Clean up global signals associated with this extension
        if (this._settings) {
            this._settings.disconnectObject(this);
        }
        global.display.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);

        if (this._monitorCancellable) {
            this._monitorCancellable.cancel();
            this._monitorCancellable = null;
        }
        this._monitorInfo = null;
        this._monitorsChangedUntil = 0;

        this._destroyIndicator();
        this._destroyQuickSettings();

        // Clean up all managed windows
        for (const window of this._handles.keys()) {
            this._cleanupWindow(window);
        }
        this._handles.clear();

        // Clean up probes
        if (this._probes) {
            for (const [window, ids] of this._probes) {
                ids.forEach(id => {
                    window.disconnect(id);
                });
            }
            this._probes.clear();
        }

        this._settings = null;
        this._configs = [];
        this._globalDefaults = {};
        this._functionalityEnabled = true;
    }

    _updateWindowMenu() {
        const show = this._settings.get_boolean('show-window-menu');
        if (show) {
            if (!this._windowMenu) {
                this._windowMenu = new DejaWindowMenu(this);
                this._windowMenu.enable();
            }
        } else if (this._windowMenu) {
            this._windowMenu.disable();
            this._windowMenu = null;
        }
    }

    // --- TOP BAR INDICATOR ---

    _updateIndicator() {
        const show = this._settings.get_boolean('show-indicator');
        if (show) {
            this._createIndicator();
        } else {
            this._destroyIndicator();
        }
    }

    _createIndicator() {
        if (this._indicator) return;

        const indicator = new PanelMenu.Button(0.0, this.metadata.name, false);
        const iconPath = GLib.build_filenamev([this.path, 'icons', 'deja-window-symbolic.png']);
        indicator.add_child(new St.Icon({
            gicon: Gio.icon_new_for_string(iconPath),
            style_class: 'system-status-icon'
        }));

        const settingsItem = new PopupMenu.PopupMenuItem(_('Deja Window Settings'));
        settingsItem.connect('activate', () => this.openPreferences());
        indicator.menu.addMenuItem(settingsItem);

        // Puts every managed window back where its rule says, for layouts that
        // drifted through temporary moves and resizes. Same as the shortcut.
        const restoreAllItem = new PopupMenu.PopupMenuItem(_('Restore All Windows Now'));
        restoreAllItem.setSensitive(this._functionalityEnabled);
        restoreAllItem.connect('activate', () => this.restoreAllWindows());
        indicator.menu.addMenuItem(restoreAllItem);

        indicator.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // Logical on/off switch: bypasses window tracking/restore/save without
        // actually disabling the extension, so the indicator and this menu
        // stay available to switch it back on.
        const enabledItem = new PopupMenu.PopupSwitchMenuItem(_('Active'), this._functionalityEnabled);
        enabledItem.connect('toggled', (_item, state) => {
            this._settings.set_boolean('functionality-enabled', state);
        });
        this._settings.connectObject('changed::functionality-enabled', () => {
            const enabled = this._settings.get_boolean('functionality-enabled');
            enabledItem.setToggleState(enabled);
            restoreAllItem.setSensitive(enabled);
        }, indicator);
        indicator.menu.addMenuItem(enabledItem);

        Main.panel.addToStatusArea(this.uuid, indicator);
        this._indicator = indicator;
    }

    _destroyIndicator() {
        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
    }

    // --- QUICK SETTINGS TOGGLE ---

    _updateQuickSettings() {
        const show = this._settings.get_boolean('show-quick-settings');
        if (show) {
            this._createQuickSettings();
        } else {
            this._destroyQuickSettings();
        }
    }

    _createQuickSettings() {
        if (this._quickSettingsIndicator) return;

        const quickSettings = Main.panel.statusArea.quickSettings;
        if (!quickSettings) return;

        const iconPath = GLib.build_filenamev([this.path, 'icons', 'deja-window-symbolic.png']);
        const gicon = Gio.icon_new_for_string(iconPath);

        const toggle = new QuickSettings.QuickMenuToggle({
            title: this.metadata.name,
            gicon,
            toggleMode: true,
        });
        this._settings.bind('functionality-enabled', toggle, 'checked', Gio.SettingsBindFlags.DEFAULT);

        toggle.menu.setHeader(gicon, this.metadata.name);

        const restoreAllItem = new PopupMenu.PopupMenuItem(_('Restore All Windows Now'));
        restoreAllItem.setSensitive(this._functionalityEnabled);
        restoreAllItem.connect('activate', () => {
            Main.panel.closeQuickSettings();
            this.restoreAllWindows();
        });
        toggle.menu.addMenuItem(restoreAllItem);

        const settingsItem = new PopupMenu.PopupMenuItem(_('Deja Window Settings'));
        settingsItem.connect('activate', () => {
            Main.panel.closeQuickSettings();
            this.openPreferences();
        });
        toggle.menu.addMenuItem(settingsItem);

        this._settings.connectObject('changed::functionality-enabled', () => {
            restoreAllItem.setSensitive(this._settings.get_boolean('functionality-enabled'));
        }, toggle);

        const indicator = new QuickSettings.SystemIndicator();
        indicator.quickSettingsItems.push(toggle);
        quickSettings.addExternalIndicator(indicator);
        this._quickSettingsIndicator = indicator;
    }

    _destroyQuickSettings() {
        if (this._quickSettingsIndicator) {
            this._quickSettingsIndicator.quickSettingsItems.forEach(item => item.destroy());
            this._quickSettingsIndicator.destroy();
            this._quickSettingsIndicator = null;
        }
    }

    // --- HELPER METHODS FOR API COMPATIBILITY ---

    _maximizeWindow(window) {
        if (typeof window.can_maximize === 'function' && !window.can_maximize()) return;
        window.maximize(...maximizeArgs(window.maximize));
    }

    _unmaximizeWindow(window) {
        window.unmaximize(...maximizeArgs(window.unmaximize));
    }

    // --- MONITOR TOPOLOGY & PER-LAYOUT STATE HELPERS ---

    _isInMonitorChangeGrace() {
        return this._monitorsChangedUntil > 0 && GLib.get_monotonic_time() < this._monitorsChangedUntil;
    }

    _queryLogicalMonitorsSync(monitorManager) {
        const logicalMonitors = monitorManager.get_logical_monitors();
        const entries = [];
        for (const lm of logicalMonitors) {
            const index = lm.get_number();
            const physMonitors = lm.get_monitors().map(m => ({
                connector: m.get_connector?.() || '',
                vendor: m.get_vendor?.() || '',
                product: m.get_product?.() || '',
                serial: m.get_serial?.() || '',
            }));
            if (index >= 0 && physMonitors.length > 0) {
                entries.push({ index, monitors: physMonitors });
            }
        }
        return buildMonitorInfo(entries);
    }

    // Async D-Bus fallback for GNOME 46–48 where Meta.MonitorManager.get_logical_monitors()
    // is not introspectable. Never call DisplayConfig synchronously from inside gnome-shell:
    // gnome-shell owns that bus name, so a sync call deadlocks the compositor.
    _queryDisplayConfigAsync(monitorManager) {
        if (this._monitorCancellable) {
            this._monitorCancellable.cancel();
        }
        const cancellable = new Gio.Cancellable();
        this._monitorCancellable = cancellable;

        Gio.DBus.session.call(
            'org.gnome.Mutter.DisplayConfig',
            '/org/gnome/Mutter/DisplayConfig',
            'org.gnome.Mutter.DisplayConfig',
            'GetCurrentState',
            null,
            null,
            Gio.DBusCallFlags.NONE,
            -1,
            cancellable,
            (conn, res) => {
                if (this._monitorCancellable !== cancellable) return;
                this._monitorCancellable = null;

                try {
                    const reply = conn.call_finish(res);
                    const [_serial, _monitors, logicalMonitors] = reply.deepUnpack();
                    const entries = [];
                    const nMonitors = global.display.get_n_monitors();

                    for (const [x, y, _scale, _transform, _primary, monitors] of logicalMonitors) {
                        if (!monitors || monitors.length === 0) continue;
                        const physMonitors = monitors.map(([connector, vendor, product, serial]) => ({
                            connector: connector || '',
                            vendor: vendor || '',
                            product: product || '',
                            serial: serial || '',
                        }));

                        let index = -1;
                        for (const pm of physMonitors) {
                            if (pm.connector && typeof monitorManager?.get_monitor_for_connector === 'function') {
                                const found = monitorManager.get_monitor_for_connector(pm.connector);
                                if (found >= 0) {
                                    index = found;
                                    break;
                                }
                            }
                        }
                        if (index < 0) {
                            for (let i = 0; i < nMonitors; i++) {
                                const geom = global.display.get_monitor_geometry(i);
                                if (geom && geom.x === x && geom.y === y) {
                                    index = i;
                                    break;
                                }
                            }
                        }

                        if (index >= 0) {
                            entries.push({ index, monitors: physMonitors });
                        }
                    }

                    this._monitorInfo = buildMonitorInfo(entries);
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                        console.error('[DejaWindow] Failed to query DisplayConfig:', e);
                    }
                }
            }
        );
    }

    _refreshMonitorInfo() {
        const monitorManager = global.backend?.get_monitor_manager?.();
        if (typeof monitorManager?.get_logical_monitors === 'function') {
            this._monitorInfo = this._queryLogicalMonitorsSync(monitorManager);
            return;
        }
        // Invalidate the cached layout until the fresh async query completes.
        this._monitorInfo = null;
        this._queryDisplayConfigAsync(monitorManager);
    }

    _getMonitorInfo() {
        const monitorManager = global.backend?.get_monitor_manager?.();
        if (typeof monitorManager?.get_logical_monitors === 'function') {
            this._monitorInfo = this._queryLogicalMonitorsSync(monitorManager);
            return this._monitorInfo;
        }

        if (this._monitorInfo && this._monitorInfo.nMonitors === global.display.get_n_monitors()) {
            return this._monitorInfo;
        }
        return null;
    }

    // Resolves which saved state applies for the current monitor configuration.
    // Returns { state, isLegacy, allowLegacyPosition } or null when this app has
    // never been saved in the current monitor configuration.
    _resolveStateForLayout(entry, monitorInfo) {
        if (!entry) return null;

        if (monitorInfo && entry.layouts && entry.layouts[monitorInfo.layoutKey]) {
            return {
                state: entry.layouts[monitorInfo.layoutKey],
                isLegacy: false,
                allowLegacyPosition: false,
            };
        }

        const hasLegacyFields = LEGACY_STATE_KEYS.some(key => entry[key] !== undefined);
        if (!hasLegacyFields) return null;

        // Legacy flat entries predate per-layout profiles and stored raw Mutter
        // monitor indices (usually 0 from single-monitor sessions). On a single
        // monitor that is unambiguous; with 2+ monitors attached, index 0 may now
        // belong to a secondary screen, so ignore legacy monitor/x/y and let Mutter
        // pick the monitor while still carrying over non-positional state.
        return {
            state: entry,
            isLegacy: true,
            allowLegacyPosition: global.display.get_n_monitors() === 1,
        };
    }

    // Helper to update configs from settings
    _updateConfigs() {
        try {
            const json = this._settings.get_string('window-app-configs');
            this._configs = JSON.parse(json) || [];
        } catch (e) {
            console.error('[DejaWindow] Error parsing window-app-configs:', e);
            this._configs = [];
        }

        this._cleanupStaleHandles();
    }

    // Helper to update Global Defaults from settings
    _updateGlobalDefaults() {
        try {
            const json = this._settings.get_string('window-global-defaults');
            this._globalDefaults = JSON.parse(json) || {};
        } catch (e) {
            console.error('[DejaWindow] Error parsing window-global-defaults:', e);
            this._globalDefaults = {};
        }

        this._cleanupStaleHandles();
    }

    // Tears down any managed window that no longer resolves to an explicit
    // config or Global Defaults (e.g. config removed, or excluded from defaults).
    _cleanupStaleHandles() {
        for (const [window, handle] of this._handles) {
            // Check validity before accessing props
            if (!window || !window.get_workspace()) continue;

            this._releaseIfIneligible(window);
        }
    }

    // Stops managing a window that no longer qualifies: its config is gone, or it
    // changed type after creation. Desktop shells such as DING map their windows as
    // NORMAL and turn them into DESKTOP/DOCK right after; restoring 'above' there
    // would lift a desktop surface over every application window.
    _releaseIfIneligible(window) {
        if (this._isValidManagedWindow(window) && this._getEffectiveConfig(window)) return false;

        debug(`[DejaWindow] No longer managing: ${window.get_wm_class()} / ${window.get_title()}`);
        this._cleanupWindow(window);
        return true;
    }

    // Adopts any currently open, not-yet-managed windows. Used when Global
    // Defaults are enabled/edited at runtime, so already-open windows don't
    // require an extension reload to start being managed.
    _adoptUnmanagedWindows() {
        const windows = global.display.get_tab_list(Meta.TabList.NORMAL, null);
        for (const window of windows) {
            if (this._handles.has(window)) continue;
            this._checkAndSetup(window);
        }
    }

    // Tests a single config's pattern against a window, per its match_mode and
    // is_regex. Ignores the config's 'enabled' flag: callers that care about it
    // (like _getConfigForWindow) check it themselves, while the capture request
    // path deliberately matches disabled rules too.
    _windowMatchesConfig(config, window) {
        const mode = config.match_mode || 'wm_class';
        const valueToCheck = mode === 'title' ? window.get_title() : window.get_wm_class();
        if (!valueToCheck) return false;

        if (!config.is_regex) return config.wm_class === valueToCheck;

        try {
            return new RegExp(config.wm_class).test(valueToCheck);
        } catch (e) {
            console.error(`[DejaWindow] Invalid regex in rule: ${config.wm_class}`, e);
            return false;
        }
    }

    // Helper to find a matching config for a given Window
    _getConfigForWindow(window) {
        if (!window) return null;

        // A disabled rule is treated as if it didn't exist: same effect as
        // deleting it, but its definition/customization is preserved.
        return this._configs.find(c => c.enabled !== false && this._windowMatchesConfig(c, window));
    }

    // Resolves the config and identity that should govern a window: an explicit
    // per-app config always wins; otherwise, if Global Defaults are enabled, the
    // window is NORMAL, and its wm_class isn't excluded, fall back to the Global
    // Defaults object. Identity is always the window's own live wm_class in the
    // fallback case (never a fixed value on the defaults object itself), so each
    // app still gets its own slot in window-app-states instead of colliding.
    _getEffectiveConfig(window) {
        if (!window) return null;

        const explicit = this._getConfigForWindow(window);
        if (explicit) {
            return { config: explicit, identity: explicit.wm_class };
        }

        if (!this._globalDefaults.enabled) return null;
        if (window.get_window_type() !== Meta.WindowType.NORMAL) return null;

        const wmClass = window.get_wm_class();
        if (!wmClass) return null;
        if (this._isExcludedFromDefaults(window, wmClass)) return null;

        return { config: this._globalDefaults, identity: wmClass };
    }

    // Checks whether a window is excluded from Global Defaults via the
    // excluded_apps rules, which mirror per-app config matching (match_mode
    // 'wm_class'|'title', optional regex, 'wm_class' field holding the pattern).
    _isExcludedFromDefaults(window, wmClass) {
        const rules = this._globalDefaults.excluded_apps || [];
        if (rules.length === 0) return false;

        const title = window.get_title();
        return rules.some(rule => {
            const valueToCheck = (rule.match_mode === 'title') ? title : wmClass;
            if (!valueToCheck) return false;
            try {
                return rule.is_regex ? new RegExp(rule.wm_class).test(valueToCheck) : rule.wm_class === valueToCheck;
            } catch (e) {
                console.error(`[DejaWindow] Invalid regex in excluded_apps: ${rule.wm_class}`, e);
                return false;
            }
        });
    }

    // Handles a "save current window state" request written to
    // capture-state-request by prefs.js: snapshots the current geometry/state of
    // a window matching the given rule into window-app-states, so the rule can be
    // pinned to an exact layout without having to unlock it, nudge the window,
    // wait for the debounced save and lock it again (prefs only offers the
    // button on rules that are already locked).
    //
    // The reply travels back on the same key as a 'status' field, which prefs.js
    // consumes and clears — the branch below ignores anything carrying a status
    // so our own reply doesn't re-enter this handler.
    _handleCaptureRequest() {
        if (!this._settings) return;

        const raw = this._settings.get_string('capture-state-request');
        if (!raw) return;

        let request = null;
        try {
            request = JSON.parse(raw);
        } catch (e) {
            request = null;
        }
        if (!request || request.status || !request.wm_class) return;

        const matchMode = request.match_mode || 'wm_class';
        const reply = (status) => {
            this._settings.set_string('capture-state-request',
                JSON.stringify({ status, wm_class: request.wm_class, match_mode: matchMode }));
        };

        // Matched on identity (pattern + mode), not by matching a window, since
        // the rule may well be disabled right now — the user is still entitled
        // to pin its geometry.
        const config = this._configs.find(c =>
            c.wm_class === request.wm_class && (c.match_mode || 'wm_class') === matchMode);
        if (!config) {
            reply('no-rule');
            return;
        }

        // Tab list is MRU-ordered, so the first match is the window the user most
        // recently interacted with — the one they mean by "the current window".
        const window = global.display.get_tab_list(Meta.TabList.NORMAL, null)
            .find(w => this._isValidManagedWindow(w) && this._windowMatchesConfig(config, w));

        reply(this.captureWindowState(window, config.wm_class) ? 'saved' : 'no-window');
    }

    // Re-applies the saved layout of every managed window that is open right
    // now and has a saved state for the current monitor layout. Windows without
    // a saved state (or still opening) are left untouched, and automatic
    // workspace switching is suppressed so a bulk restore never jumps desktops.
    // Triggered by the indicator menu, the restore-all-shortcut keybinding and
    // the restore-all-request key (prefs.js). Returns how many were scheduled.
    restoreAllWindows() {
        if (!this._functionalityEnabled) return 0;

        let savedStates = {};
        try {
            savedStates = JSON.parse(this._settings.get_string('window-app-states')) || {};
        } catch (e) {
            console.error('[DejaWindow] Error reading window-app-states:', e);
            return 0;
        }

        const monitorInfo = this._getMonitorInfo();
        let count = 0;
        for (const [window, handle] of this._handles) {
            if (!window || !window.get_workspace()) continue;
            if (!this._isValidManagedWindow(window)) continue;

            // Leave windows that haven't finished their initial open/restore yet.
            if (!handle.isRestoreApplied || handle.restoreIdleId) continue;

            const effective = this._getEffectiveConfig(window);
            if (!effective) continue;

            // Skip windows with no saved state for the current monitor layout so
            // a bulk restore never unexpectedly centers unsaved windows.
            if (!this._resolveStateForLayout(savedStates[effective.identity], monitorInfo)) continue;

            // Drop any pending debounced save so a recent temporary move cannot
            // overwrite the saved state before the bulk restore runs.
            if (handle.timeoutId) {
                GLib.source_remove(handle.timeoutId);
                handle.timeoutId = 0;
            }

            this._applySavedState(window, effective.identity, effective.config, { isBulkRestore: true });
            count++;
        }

        debug(`[DejaWindow] Restore all: ${count} window(s)`);
        return count;
    }

    // Snapshots a specific window's current geometry/state into
    // window-app-states under the given identity, writing every field (see
    // CAPTURE_ALL_FLAGS) regardless of the rule's restore_* flags. Public
    // because windowMenu.js calls it directly — running in this same process,
    // it already holds the Meta.Window and needs no capture-state-request
    // round-trip. Returns false if the window can't be snapshotted.
    captureWindowState(window, identity) {
        if (!window || !identity || !window.get_workspace()) return false;

        const rect = window.get_frame_rect();
        const isMaximized = isFullyMaximized(window);
        const workspace = window.get_workspace();
        const workspaceIndex = workspace.index();
        const monitorIndex = window.get_monitor();
        const workArea = workspace.get_work_area_for_monitor(monitorIndex);

        return this._performSave(identity, monitorIndex, rect.x, rect.y, rect.width, rect.height,
            CAPTURE_ALL_FLAGS, isMaximized, workspaceIndex, window.minimized, window.above, window.on_all_workspaces,
            workArea);
    }

    // Helper to record a new WM_CLASS in the known-wm-classes setting
    _recordWmClass(wmClass) {
        if (!wmClass) return;
        let known = this._settings.get_value('known-wm-classes').recursiveUnpack();
        if (!known.includes(wmClass)) {
            known.push(wmClass);
            // Sort to look nice
            known.sort();
            this._settings.set_value('known-wm-classes', new GLib.Variant('as', known));
        }
    }

    // Helper to record a new window title in the known-window-titles setting
    // (feeds the prefs pickers when match_mode is 'title'). Capped because,
    // unlike WM_CLASSes, titles are unbounded (e.g. browser tab titles).
    _recordTitle(title) {
        if (!title) return;
        let known = this._settings.get_value('known-window-titles').recursiveUnpack();
        if (known.includes(title)) return;
        if (known.length >= 200) return;
        known.push(title);
        known.sort();
        this._settings.set_value('known-window-titles', new GLib.Variant('as', known));
    }

    // Helper to cleanup a window. Disconnects signals and removes timeout if pending.
    _cleanupWindow(window) {
        const handle = this._handles.get(window);
        if (!handle) return;

        // Remove timeout if pending
        if (handle.timeoutId) {
            GLib.source_remove(handle.timeoutId);
            handle.timeoutId = 0;
        }
        // Remove workspace timeout if pending
        if (handle.wsTimeoutId) {
            GLib.source_remove(handle.wsTimeoutId);
            handle.wsTimeoutId = 0;
        }
        // Remove the restore idle source if it has not run yet
        if (handle.restoreIdleId) {
            GLib.source_remove(handle.restoreIdleId);
            handle.restoreIdleId = 0;
        }

        // Disconnect all signals on the window associated with 'this' extension
        // This replaces the manual loop and try-catch blocks
        window.disconnectObject(this);

        // Disconnect any tracked actors
        handle.actors?.forEach(actor => {
            actor.disconnectObject(this);
        });

        this._handles.delete(window);
    }

    // Helper to check if a window is valid for management (NOT override_redirect)
    _isValidManagedWindow(window) {
        // Skip override_redirect windows (tooltips, dnd, menus, etc)
        // This prevents "assertion '!window->override_redirect' failed" errors
        if (window.is_override_redirect()) return false;

        // Optionally, ensure it is a normal window type (or Dialog/Utility if desired)
        // Meta.WindowType.NORMAL = 0
        const type = window.get_window_type();
        if (type !== Meta.WindowType.NORMAL && type !== Meta.WindowType.DIALOG && type !== Meta.WindowType.UTILITY) {
            return false;
        }
        return true;
    }

    // Helper to handle window creation. Records WM_CLASS and checks if we should manage the window.
    _onWindowCreated(window) {
        // First check: Is this a manage-able window?
        if (!this._isValidManagedWindow(window)) return;

        // If we're already handling this window, exit early.
        if (this._handles.has(window)) return;

        // Record class/title if available immediately
        if (window.get_wm_class()) {
            this._recordWmClass(window.get_wm_class());
        }
        if (window.get_title()) {
            this._recordTitle(window.get_title());
        }

        // Try to setup immediately
        if (this._checkAndSetup(window)) return;

        // If not matched yet, we listen for property changes (wm-class or title)
        // that might allow a match later (e.g. title is set after creation).
        this._attachProbe(window);
    }

    _attachProbe(window) {
        if (!this._probes) this._probes = new Map();
        if (this._probes.has(window)) return;

        const onPropChanged = () => {
            if (window.get_wm_class()) {
                this._recordWmClass(window.get_wm_class());
            }
            if (window.get_title()) {
                this._recordTitle(window.get_title());
            }

            if (this._checkAndSetup(window)) {
                // Window matched and setup! Remove probes.
                this._removeProbe(window);
            }
        };

        // We use manual connections to avoid conflict with connectObject('this') usage in managed state,
        // and to allow precise cleanup of just these listeners.
        const id1 = window.connect('notify::wm-class', onPropChanged);
        const id2 = window.connect('notify::title', onPropChanged);

        // Also listen for unmanaging to cleanup probes
        const id3 = window.connect('unmanaging', () => this._removeProbe(window));

        this._probes.set(window, [id1, id2, id3]);
    }

    _removeProbe(window) {
        if (!this._probes || !this._probes.has(window)) return;
        const ids = this._probes.get(window);
        ids.forEach(id => {
            window.disconnect(id);
        });
        this._probes.delete(window);
    }

    // Helper to check if we should manage a window. If so, sets up listeners.
    _checkAndSetup(window) {
        // Bypassed: skip adopting new windows entirely, no side effects.
        if (!this._functionalityEnabled) return false;

        // Double check validity before setup
        if (!this._isValidManagedWindow(window)) return false;

        // Check if we should manage this window (explicit config or Global Defaults)
        const effective = this._getEffectiveConfig(window);
        if (effective && effective.identity) {
            this._setupListeners(window, effective.identity);
            return true;
        }
        return false;
    }

    // Sets up specific listeners for configured windows to handle resizing, positioning, and saving state.
    _setupListeners(window, identity) {
        if (this._handles.has(window)) return;

        debug('[DejaWindow] Setup listeners for:', identity);

        const handle = {
            timeoutId: 0,               // Store timeout ID
            wsTimeoutId: 0,             // Store workspace timeout ID
            restoreIdleId: 0,           // Store the pending restore idle ID
            pendingOverviewRestore: false,
            // Track if restore has been applied. Windows re-adopted after a session unlock start
            // out as already restored: they keep saving, but are never re-placed.
            isRestoreApplied: this._adoptWithoutRestore === true,
            actors: []                  // Track actors to disconnectObject if window closes
        };
        this._handles.set(window, handle);

        // --- RESTORE LOGIC ---

        const actor = window.get_compositor_private();
        if (actor) {
            this._waitForActorMap(window, actor);
        } else {
            debug('[DejaWindow] Waiting for Compositor Private (Actor):', identity);
            // notify::compositor-private is a signal on the WINDOW
            window.connectObject('notify::compositor-private', () => {
                const newActor = window.get_compositor_private();
                if (newActor) {
                    debug('[DejaWindow] Compositor Private (Actor) available:', identity);
                    this._waitForActorMap(window, newActor);
                }
            }, this);
        }

        // --- SAVE LOGIC ---

        // Helper to handle window changes. Logs the window's frame rect and checks if we should save the window's state.
        const handleWindowChange = (window) => {
            // Bypassed: no saving while the logical switch is off.
            if (!this._functionalityEnabled) return;

            // If we haven't finished the initial restore, don't save anything!
            // Avoid overwriting saved state with partial coordinates during opening.
            if (!handle.isRestoreApplied) return;

            // Ignore Mutter's automatic coordinate shifts / relocations right after a
            // monitor plug/unplug so they don't clobber the saved layout.
            if (this._isInMonitorChangeGrace()) return;

            if (handle.timeoutId) {
                GLib.source_remove(handle.timeoutId);
                handle.timeoutId = 0;
            }

            // Dynamically get current config to respect live changes
            const effective = this._getEffectiveConfig(window);
            if (!effective || effective.config.locked === true) return;

            // Schedule a timeout to save the window's state
            handle.timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
                handle.timeoutId = 0;

                if (!this._functionalityEnabled || this._isInMonitorChangeGrace()) {
                    return GLib.SOURCE_REMOVE;
                }

                const workspace = window.get_workspace();
                if (!workspace) return GLib.SOURCE_REMOVE;

                const currentEffective = this._getEffectiveConfig(window);
                if (!currentEffective || currentEffective.config.locked === true) {
                    return GLib.SOURCE_REMOVE;
                }

                // Read geometry, monitor, workspace and flags together so a stale
                // pre-debounce frame rect can never be paired with a new monitor.
                debug('[DejaWindow] Window changed (debounced):', identity);
                const rect = window.get_frame_rect();
                const isMaximized = isFullyMaximized(window);
                const workspaceIndex = workspace.index();
                const monitorIndex = window.get_monitor();
                const workArea = workspace.get_work_area_for_monitor(monitorIndex);

                this._performSave(currentEffective.identity, monitorIndex, rect.x, rect.y, rect.width, rect.height,
                    currentEffective.config, isMaximized, workspaceIndex, window.minimized, window.above, window.on_all_workspaces,
                    workArea);

                return GLib.SOURCE_REMOVE;
            });
        };

        // Helper to handle window unmanaging. Saves the window's state.
        const handleWindowUnmanaging = () => {
            debug('[DejaWindow] Window unmanaged:', identity);
            // Last save before closing (skipped while bypassed or mid-hotplug)
            if (this._functionalityEnabled && handle.isRestoreApplied && !this._isInMonitorChangeGrace()) {
                const rect = window.get_frame_rect();
                const isMaximized = isFullyMaximized(window);

                // Get additional states
                const workspace = window.get_workspace();
                const workspaceIndex = workspace ? workspace.index() : -1;
                const monitorIndex = window.get_monitor();
                const workArea = workspace
                    ? workspace.get_work_area_for_monitor(monitorIndex)
                    : (monitorIndex >= 0 ? Main.layoutManager.getWorkAreaForMonitor(monitorIndex) : null);

                const effective = this._getEffectiveConfig(window);

                if (effective && effective.config.locked !== true) {
                    this._performSave(effective.identity, monitorIndex, rect.x, rect.y, rect.width, rect.height,
                        effective.config, isMaximized, workspaceIndex, window.minimized, window.above, window.on_all_workspaces,
                        workArea);
                }
            }
            this._cleanupWindow(window);
        };

        // Connect signals using connectObject bound to 'this' extension instance
        window.connectObject('unmanaging', () => handleWindowUnmanaging(), this);
        window.connectObject('size-changed', () => handleWindowChange(window), this);
        window.connectObject('position-changed', () => handleWindowChange(window), this);
        window.connectObject('workspace-changed', () => handleWindowChange(window), this);
        window.connectObject('notify::minimized', () => handleWindowChange(window), this);
        window.connectObject('notify::above', () => handleWindowChange(window), this);
        window.connectObject('notify::on-all-workspaces', () => handleWindowChange(window), this);
        window.connectObject('notify::window-type', () => this._releaseIfIneligible(window), this);
    }

    // Triggers initial restore for a tracked window if not yet applied.
    _triggerRestore(window) {
        const handle = this._handles.get(window);
        if (!handle || handle.isRestoreApplied) return;
        if (Main.overview.visible) {
            handle.pendingOverviewRestore = true;
            return;
        }
        const effective = this._getEffectiveConfig(window);
        if (effective) {
            this._applySavedState(window, effective.identity, effective.config);
        }
    }

    // Waits for a window's compositor actor to become mapped before triggering
    // initial restore. Safe to re-call if the actor transiently unmaps before
    // the queued restore idle runs.
    _waitForActorMap(window, actor) {
        const handle = this._handles.get(window);
        if (!handle || handle.isRestoreApplied) return;

        if (Main.overview.visible) {
            handle.pendingOverviewRestore = true;
            return;
        }

        if (actor.mapped) {
            this._triggerRestore(window);
            return;
        }

        if (handle.actors.includes(actor)) return;

        actor.connectObject('notify::mapped', () => {
            if (!actor.mapped) return;

            actor.disconnectObject(this);
            const idx = handle.actors.indexOf(actor);
            if (idx !== -1) handle.actors.splice(idx, 1);

            this._triggerRestore(window);
        }, this);

        handle.actors.push(actor);
    }

    // Re-triggers restores that were deferred while the Activities overview was
    // open (e.g. autostart applications opening at login).
    _flushDeferredRestores() {
        if (!this._functionalityEnabled) return;

        for (const [window, handle] of this._handles) {
            if (!handle.pendingOverviewRestore || handle.isRestoreApplied) continue;
            handle.pendingOverviewRestore = false;

            if (!window || !window.get_workspace()) continue;
            const actor = window.get_compositor_private();
            if (actor) {
                this._waitForActorMap(window, actor);
            }
        }
    }

    // Applies the saved size and/or position, or falls back to centering if position is invalid/not requested.
    // When isBulkRestore is true (on-demand Restore All), already-managed windows are re-applied without
    // resetting isRestoreApplied (so unmapped actors on inactive workspaces or minimized windows are still
    // restored and can never get stuck with saving disabled), unsaved windows are skipped instead of
    // centered, and switch_to_workspace is suppressed.
    _applySavedState(window, identity, config, { isBulkRestore = false } = {}) {
        const handle = this._handles.get(window);
        // A restore already applied — or already scheduled, since several signals can
        // trigger one before the idle runs — needs no second source.
        if (!handle || handle.restoreIdleId) return;
        if (!isBulkRestore && handle.isRestoreApplied) return;

        // Use idle_add LOW PRIORITY to ensure we run after any pending internal Mutter layout logic.
        // This is not a delay (time-based), but a priority-based scheduling. The id lives on the
        // handle so _cleanupWindow() drops the source if the window closes — or the extension is
        // disabled — before it runs. Every path below returns SOURCE_REMOVE, so the id is stale
        // from the moment the callback starts.
        handle.restoreIdleId = GLib.idle_add(GLib.PRIORITY_LOW, () => {
            handle.restoreIdleId = 0;

            if (!isBulkRestore && handle.isRestoreApplied) return GLib.SOURCE_REMOVE;

            // Check if the window still exists
            if (!window.get_workspace()) return GLib.SOURCE_REMOVE;

            // Final Safety Check: Avoid Override Redirect windows
            if (window.is_override_redirect()) return GLib.SOURCE_REMOVE;

            // If the Activities overview opened before the idle ran, defer the
            // initial restore until the overview finishes hiding.
            if (!isBulkRestore && Main.overview.visible) {
                handle.pendingOverviewRestore = true;
                return GLib.SOURCE_REMOVE;
            }

            // Double check actor mapping on initial open; on bulk restore, windows on
            // inactive workspaces or minimized have actor.mapped === false but are still
            // live managed windows that should be restored. If an opening actor
            // transiently unmapped before this idle ran, re-arm the map listener
            // instead of abandoning the window permanently.
            const actor = window.get_compositor_private();
            if (!actor) {
                debug(`[DejaWindow] Window ${identity} actor not ready in idle, skipping...`);
                return GLib.SOURCE_REMOVE;
            }
            if (!isBulkRestore && !actor.mapped) {
                debug(`[DejaWindow] Window ${identity} actor transiently unmapped in idle, re-waiting...`);
                this._waitForActorMap(window, actor);
                return GLib.SOURCE_REMOVE;
            }

            // The window may have changed type since the restore was scheduled.
            if (this._releaseIfIneligible(window)) return GLib.SOURCE_REMOVE;

            handle.isRestoreApplied = true;

            const needsRestore = config.restore_size || config.restore_pos || config.restore_maximized ||
                config.restore_workspace || config.restore_minimized || config.restore_above || config.restore_sticky;

            if (!needsRestore) {
                if (!isBulkRestore) this._centerWindow(window);
                return GLib.SOURCE_REMOVE;
            }

            // ... (Rest of logic remains mostly same, just retrieving settings) ...
            let savedStates = {};
            try {
                savedStates = JSON.parse(this._settings.get_string('window-app-states')) || {};
            } catch (e) {
                console.error('[DejaWindow] Error reading window-app-states:', e);
            }

            // Get saved state for this window in the current monitor configuration
            const monitorInfo = this._getMonitorInfo();
            const resolved = this._resolveStateForLayout(savedStates[identity], monitorInfo);
            if (isBulkRestore && !resolved) return GLib.SOURCE_REMOVE;

            const state = resolved ? resolved.state : {};
            const isLegacy = resolved ? resolved.isLegacy : false;
            const allowLegacyPosition = resolved ? resolved.allowLegacyPosition : false;
            debug('[DejaWindow] Restoring state for:', identity, monitorInfo?.layoutKey, state);

            const rect = window.get_frame_rect();

            // Retrieve target dimensions
            let targetW = rect.width;
            let targetH = rect.height;

            // Restore size if requested and available
            const hasSavedSize = Boolean(config.restore_size && state.width && state.height &&
                state.width > 50 && state.height > 50);
            if (hasSavedSize) {
                targetW = state.width;
                targetH = state.height;
            }

            // Before we can determine the work area, make sure the window is on the saved monitor.
            // Monitor indices in Mutter are positional (not primary-first and not stable across
            // monitor layouts), so per-layout states reference physical monitor IDs resolved back
            // to live indices. With no state saved for the current layout (or an ambiguous legacy
            // state in a multi-monitor setup), leave the window on the monitor Mutter picked.
            let targetMonitor;
            if (config.restore_pos) {
                if (!isLegacy) {
                    if (state.monitorId && monitorInfo) {
                        targetMonitor = monitorInfo.idToIndex.get(state.monitorId);
                    }
                } else if (allowLegacyPosition) {
                    targetMonitor = state.monitor ?? (state.x !== undefined ? 0 : undefined);
                }
            }
            // The saved monitor index may no longer exist (monitor unplugged, layout changed since last save).
            // Passing an out-of-range index to move_to_monitor() hits a fatal assertion in Mutter and crashes
            // the whole gnome-shell process, so it must be validated against the currently connected monitors.
            if (targetMonitor !== undefined && targetMonitor !== window.get_monitor() &&
                targetMonitor >= 0 && targetMonitor < global.display.get_n_monitors()) {
                // Restore (move) the window to the saved monitor
                window.move_to_monitor(targetMonitor);
            }

            // Retrieve target position
            const currentRect = window.get_frame_rect();
            let targetX = currentRect.x;
            let targetY = currentRect.y;
            const monitorIndex = window.get_monitor();
            const workspace = window.get_workspace();
            if (!workspace) return GLib.SOURCE_REMOVE;

            const workArea = workspace.get_work_area_for_monitor(monitorIndex);
            if (!workArea) return GLib.SOURCE_REMOVE;

            // Restore position if requested and valid (work-area-relative for per-layout states,
            // absolute only for unambiguous single-monitor legacy states).
            let savedX;
            let savedY;
            if (!isLegacy && state.rx !== undefined && state.ry !== undefined) {
                savedX = workArea.x + state.rx;
                savedY = workArea.y + state.ry;
            } else if (isLegacy && allowLegacyPosition && state.x !== undefined && state.y !== undefined) {
                savedX = state.x;
                savedY = state.y;
            }

            const hasValidSavedPos = Boolean(config.restore_pos && savedX !== undefined && savedY !== undefined &&
                this._isPointInWorkArea(savedX, savedY, workArea));
            // Smart Centering only applies on initial open when Position restore is enabled
            // and no saved position exists yet; rules with Position disabled (e.g. maximized-only)
            // leave the window's placement up to Mutter and the application.
            const wantsPosition = hasValidSavedPos || (!isBulkRestore && Boolean(config.restore_pos));
            if (hasValidSavedPos) {
                targetX = savedX;
                targetY = savedY;
            } else if (wantsPosition) {
                targetX = Math.round(workArea.x + (workArea.width - targetW) / 2);
                targetY = Math.round(workArea.y + (workArea.height - targetH) / 2);
            }

            if (config.avoid_overlap !== false && wantsPosition) {
                // Avoid overlapping with existing windows of the same class
                [targetX, targetY] = this._findFreePosition(workspace, window, identity, targetX, targetY);

                // Final check to ensure we didn't drift out of the work area completely
                // If we did, we might want to clamp or just accept it.
                // For now, let's just clamp the top-left to be somewhat visible.
                if (targetX > workArea.x + workArea.width - 50) targetX = workArea.x + workArea.width - 50;
                if (targetY > workArea.y + workArea.height - 50) targetY = workArea.y + workArea.height - 50;
            }

            debug(`[DejaWindow] Applying State for ${identity}: ${targetW}x${targetH} @ ${targetX},${targetY}`);

            const isAnyMaximized = Boolean(window.maximized_horizontally || window.maximized_vertically);
            const isMaximized = isFullyMaximized(window);
            const needsGeometryUpdate = wantsPosition || hasSavedSize;

            // If the window is already maximized and we are NOT configured to restore maximized state,
            // we should not interfere (do not unmaximize, do not apply geometry).
            // If we ARE configured to restore maximized state and have geometry to apply, unmaximize
            // first so the underlying normal geometry is applied cleanly before re-maximizing.
            // If neither position nor size is restored (e.g. maximized-only rules), skip
            // move_resize_frame() and only toggle the maximized state when it differs.
            if (needsGeometryUpdate && (!isAnyMaximized || config.restore_maximized)) {
                if (isAnyMaximized) {
                    this._unmaximizeWindow(window);
                }
                // Apply geometry
                window.move_resize_frame(true, targetX, targetY, targetW, targetH);
            } else if (!needsGeometryUpdate && config.restore_maximized && state.maximized === false && isMaximized) {
                this._unmaximizeWindow(window);
            }

            // Restore Workspace
            if (config.restore_workspace && state.workspace !== undefined && state.workspace !== -1) {
                const ws = global.workspace_manager.get_workspace_by_index(state.workspace);
                if (ws) {
                    if (ws !== window.get_workspace()) window.change_workspace(ws);

                    // Switch to desktop if configured (suppressed on bulk restore so restoring
                    // windows across multiple workspaces never jumps the active desktop)
                    if (!isBulkRestore && config.switch_to_workspace && ws !== global.workspace_manager.get_active_workspace()) {
                        const h = this._handles.get(window);
                        if (h) {
                            // Clear any pending timeout
                            if (h.wsTimeoutId) {
                                GLib.source_remove(h.wsTimeoutId);
                                h.wsTimeoutId = 0;
                            }

                            // Slight delay to ensure the window is visually positioned before switching
                            h.wsTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
                                ws.activate(global.get_current_time());
                                h.wsTimeoutId = 0;
                                return GLib.SOURCE_REMOVE;
                            });
                        }
                    }
                }
            }

            // Restore Always on Visible Workspace (Sticky)
            // Each of the three toggles below is applied only when it actually differs from the
            // window's current state: these Meta calls are not free no-ops. In particular
            // make_above()/unmake_above() raise the window to the top of the stack, so calling
            // unmake_above() on a window that is already not above still brings it to the front.
            if (config.restore_sticky && state.sticky !== undefined && state.sticky !== window.on_all_workspaces) {
                state.sticky ? window.stick() : window.unstick();
            }

            // Restore Always on Top (Above)
            if (config.restore_above && state.above !== undefined && state.above !== window.above) {
                state.above ? window.make_above() : window.unmake_above();
            }

            // Restore Minimized
            if (config.restore_minimized && state.minimized !== undefined && state.minimized !== window.minimized) {
                state.minimized ? window.minimize() : window.unminimize();
            }

            // Apply Maximized State
            if (config.restore_maximized && state.maximized === true && !isFullyMaximized(window)) {
                this._maximizeWindow(window);
            }

            return GLib.SOURCE_REMOVE;
        });
    }

    // Saves the current window geometry to GSettings for persistence across sessions,
    // partitioned by active monitor layout and storing work-area-relative coordinates
    // against a stable physical monitor ID.
    _performSave(identity, monitorIndex, x, y, w, h, config, isMaximized, workspaceIndex, minimized, above, sticky, workArea = null) {
        if (!this._settings) return false;

        const monitorInfo = this._getMonitorInfo();
        if (!monitorInfo) return false;

        const monitorId = monitorInfo.indexToId.get(monitorIndex);
        const area = workArea || (monitorIndex >= 0 ? Main.layoutManager.getWorkAreaForMonitor(monitorIndex) : null);
        const rx = area ? Math.round(x - area.x) : undefined;
        const ry = area ? Math.round(y - area.y) : undefined;

        debug(`[DejaWindow] Saving State for ${identity} [${monitorInfo.layoutKey}]: ${w}x${h} @ rel(${rx},${ry}) on ${monitorId}`);

        let savedStates = {};
        try {
            const json = this._settings.get_string('window-app-states');
            savedStates = JSON.parse(json) || {};
        } catch (e) {
            savedStates = {};
        }

        // Initialize per-app container and current monitor layout slot
        if (!savedStates[identity] || typeof savedStates[identity] !== 'object') {
            savedStates[identity] = {};
        }
        if (!savedStates[identity].layouts || typeof savedStates[identity].layouts !== 'object') {
            savedStates[identity].layouts = {};
        }
        const existingLayoutState = savedStates[identity].layouts[monitorInfo.layoutKey];
        const layoutState = existingLayoutState ? { ...existingLayoutState } : {};

        let changed = false;

        // Save Workspace
        if (config.restore_workspace && workspaceIndex !== -1 && layoutState.workspace !== workspaceIndex) {
            layoutState.workspace = workspaceIndex;
            changed = true;
        }
        // Save Minimized
        if (config.restore_minimized && layoutState.minimized !== minimized) {
            layoutState.minimized = minimized;
            changed = true;
        }
        // Save Above
        if (config.restore_above && layoutState.above !== above) {
            layoutState.above = above;
            changed = true;
        }
        // Save Sticky
        if (config.restore_sticky && layoutState.sticky !== sticky) {
            layoutState.sticky = sticky;
            changed = true;
        }

        // Save physical monitor ID rather than Mutter's volatile monitor index.
        if (config.restore_pos && monitorId && layoutState.monitorId !== monitorId) {
            layoutState.monitorId = monitorId;
            changed = true;
        }

        // If maximized, we only save the maximized flag, NOT the current coordinates (which would be full screen).
        // Otherwise, we would overwrite the "normal" dimensions with the full-screen ones.
        if (isMaximized) {
            if (config.restore_maximized && layoutState.maximized !== true) {
                layoutState.maximized = true;
                changed = true;
            }
            // We don't save w/h/rx/ry when maximized to preserve the "unmaximized" state.
        } else {
            // If not maximized, we save dimensions and position and set maximized to false
            if (config.restore_maximized && layoutState.maximized !== false) {
                layoutState.maximized = false;
                changed = true;
            }
            if (config.restore_size && w > 50 && h > 50 &&
                (layoutState.width !== w || layoutState.height !== h)) {
                layoutState.width = w;
                layoutState.height = h;
                changed = true;
            }
            if (config.restore_pos && rx !== undefined && ry !== undefined && x > -10000 && y > -10000 &&
                (layoutState.rx !== rx || layoutState.ry !== ry)) {
                layoutState.rx = rx;
                layoutState.ry = ry;
                changed = true;
            }
        }

        // Save changes if any
        if (changed) {
            savedStates[identity].layouts[monitorInfo.layoutKey] = layoutState;

            // Once the single-monitor layout has been saved under the new layout-keyed
            // format, drop migrated legacy flat fields — unless we only saved while
            // maximized and haven't captured unmaximized rx/ry yet. In multi-monitor
            // mode, keep legacy fields intact so single-monitor fallback still works
            // when undocked.
            const canDropLegacy = monitorInfo.nMonitors === 1 &&
                (!isMaximized || savedStates[identity].x === undefined || layoutState.rx !== undefined);
            if (canDropLegacy) {
                for (const legacyKey of LEGACY_STATE_KEYS) {
                    if (legacyKey in savedStates[identity]) {
                        delete savedStates[identity][legacyKey];
                    }
                }
            }

            this._settings.set_string('window-app-states', JSON.stringify(savedStates));
        }

        return true;
    }

    // Centers the window on the current monitor's work area.
    _centerWindow(window) {
        if (!window.get_workspace()) return false;
        const monitorIndex = window.get_monitor();
        const workspace = window.get_workspace();
        const workArea = workspace.get_work_area_for_monitor(monitorIndex);
        if (!workArea) return false;

        const frameRect = window.get_frame_rect();
        const targetX = workArea.x + (workArea.width - frameRect.width) / 2;
        const targetY = workArea.y + (workArea.height - frameRect.height) / 2;

        window.move_frame(false, targetX, targetY);
    }

    // Checks if a point (top-left corner of window) is roughly within the visible work area,
    // with some tolerance (50px) to ensure the window title bar is accessible.
    _isPointInWorkArea(x, y, area) {
        return x >= area.x - 50 &&
            x <= (area.x + area.width - 50) &&
            y >= area.y - 50 &&
            y <= (area.y + area.height - 50);
    }

    // Helper to find a free position for the window to avoid overlap
    _findFreePosition(workspace, window, identity, targetX, targetY) {
        // Iterative collision detection
        // We only care about collision if we have a valid target position (either saved or centered)
        // and we want to avoid perfect overlap with existing windows of the same class.

        // Get all windows on the same workspace
        const windows = workspace.list_windows();

        // Filter for windows of the same class that are visible (not hidden/minimized)
        const others = windows.filter(w => {
            return w !== window &&
                w.get_wm_class() === identity &&
                !w.minimized &&
                w.showing_on_its_workspace();
        });

        // Loop to find a free position
        // We limit iterations to avoid infinite loops (e.g. if screen is full)
        const MAX_ITERATIONS = 50;
        const OFFSET_STEP = 50; // Approximate title bar height
        const TOLERANCE = 10;   // Pixel tolerance for "overlap"

        for (let i = 0; i < MAX_ITERATIONS; i++) {
            let collision = false;
            for (const other of others) {
                const otherRect = other.get_frame_rect();

                // Check if 'other' window is at the current candidate position (roughly)
                // We mainly care about the top-left corner matching, which causes the exact overlap occlusion.
                const dist = Math.abs(otherRect.x - targetX) + Math.abs(otherRect.y - targetY);
                if (dist < TOLERANCE) {
                    collision = true;
                    break;
                }
            }
            if (collision) {
                // Apply offset and try again
                targetX += OFFSET_STEP;
                targetY += OFFSET_STEP;
            } else {
                // No collision at this position, we are good
                break;
            }
        }
        return [targetX, targetY];
    }
}
