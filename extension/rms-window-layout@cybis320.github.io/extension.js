// RMS Window Layout -- place windows by title on GNOME/Wayland.
//
// On Wayland no outside program can see or move another program's windows, so
// devilspie2 and the xprop watcher have nothing to work with. This runs inside
// the compositor instead and does both jobs: it reads the list of windows that
// generate_layout.sh writes (~/.config/rms-window-layout/layout.json), works
// out a position for each from the primary monitor's work area (the screen
// minus the top bar and the dock), and applies it whenever a matching window
// appears or is renamed, the work area changes (another monitor or
// resolution, the dock moved), or the layout file is rewritten (which is how
// "Realign Windows" triggers it).

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

// A new window is placed at once, then again after it has been mapped and
// sized by its own toolkit, and once more for programs that resize themselves
// late in their startup.
const APPLY_DELAYS_MS = [0, 1500, 10000];
const RELOAD_DEBOUNCE_MS = 300;

// The arrangement, in pixels: station terminals in equal rows down the left,
// utilities stacked to their right, plot windows in what is left below those.
const ROW_GAP = 2;
const COLUMN_GAP = 110;
const UTILITY_HEIGHT = 300;
const UTILITY_MIN_WIDTH = 400;
const PLOT_MIN_HEIGHT = 300;
const DEFAULT_STATION_WIDTH = 1404;

function titles(value) {
    return Array.isArray(value) ? value.filter(t => typeof t === 'string') : [];
}

export default class RmsWindowLayout extends Extension {
    enable() {
        this._dir = GLib.build_filenamev([GLib.get_user_config_dir(), 'rms-window-layout']);
        GLib.mkdir_with_parents(this._dir, 0o755);
        this._layoutFile = Gio.File.new_for_path(GLib.build_filenamev([this._dir, 'layout.json']));

        this._layout = {stationWidth: DEFAULT_STATION_WIDTH, stations: [], utilities: [], plots: []};
        this._positions = new Map();   // title -> [x, y, width, height]
        this._stationMinHeight = 0;    // see _noteRefusedHeight
        this._tracked = new Map();     // Meta.Window -> {signals, timers}
        this._reloadId = 0;

        // Fires for a new monitor or resolution, and when the top bar or
        // the dock takes a different share of the screen.
        this._workAreaId = global.display.connect('workareas-changed',
            () => this._queueReload());

        this._loadLayout();
        this._fileMonitor = this._layoutFile.monitor_file(Gio.FileMonitorFlags.NONE, null);
        this._fileMonitorId = this._fileMonitor.connect('changed', () => this._queueReload());

        this._createdId = global.display.connect('window-created',
            (_display, win) => this._track(win));
        for (const actor of global.get_window_actors())
            this._track(actor.meta_window);
    }

    disable() {
        if (this._reloadId) {
            GLib.source_remove(this._reloadId);
            this._reloadId = 0;
        }
        if (this._createdId) {
            global.display.disconnect(this._createdId);
            this._createdId = 0;
        }
        if (this._workAreaId) {
            global.display.disconnect(this._workAreaId);
            this._workAreaId = 0;
        }
        if (this._fileMonitor) {
            this._fileMonitor.disconnect(this._fileMonitorId);
            this._fileMonitor.cancel();
            this._fileMonitor = null;
        }
        for (const win of [...this._tracked.keys()])
            this._untrack(win);
        this._tracked = null;
        this._positions = null;
        this._layout = null;
        this._layoutFile = null;
    }

    _loadLayout() {
        try {
            const [, bytes] = this._layoutFile.load_contents(null);
            const data = JSON.parse(new TextDecoder().decode(bytes));
            this._layout = {
                stationWidth: Number.isFinite(data.station_width) && data.station_width > 0
                    ? data.station_width : DEFAULT_STATION_WIDTH,
                stations: titles(data.stations),
                utilities: titles(data.utilities),
                plots: titles(data.plots),
            };
        } catch (e) {
            // A missing, half-written or broken file: keep the layout already
            // loaded.
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                console.warn(`RMS Window Layout: could not read ${this._layoutFile.get_path()}: ${e.message}`);
        }
        this._computePositions();
    }

    // Positions are absolute, inside the primary monitor's work area, so no
    // window ends up under the top bar or the dock.
    _computePositions() {
        const positions = new Map();
        const {stationWidth, stations, utilities, plots} = this._layout;
        const area = Main.layoutManager.getWorkAreaForMonitor(Main.layoutManager.primaryIndex);
        const right = area.x + area.width;
        const bottom = area.y + area.height;

        const width = Math.min(stationWidth, area.width);
        if (stations.length > 0) {
            let rowHeight = Math.floor(
                (area.height - (stations.length - 1) * ROW_GAP) / stations.length);
            let step = rowHeight + ROW_GAP;
            // The terminal will not go as short as a row (Ptyxis stops at 294
            // pixels): the rows have to overlap. Spread them evenly so the
            // last one still ends at the bottom of the screen.
            if (this._stationMinHeight > rowHeight && stations.length > 1) {
                rowHeight = Math.min(this._stationMinHeight, area.height);
                step = Math.floor((area.height - rowHeight) / (stations.length - 1));
            }
            stations.forEach((title, i) => positions.set(title,
                [area.x, area.y + i * step, width, rowHeight]));
        }

        // The second column takes what the stations leave. On a screen too
        // narrow for that it keeps a usable width and overlaps them instead
        // of running off the right edge.
        let x = area.x + width + COLUMN_GAP;
        let columnWidth = right - x;
        if (columnWidth < UTILITY_MIN_WIDTH) {
            columnWidth = Math.min(UTILITY_MIN_WIDTH, area.width);
            x = right - columnWidth;
        }
        let y = area.y;
        for (const title of utilities) {
            positions.set(title, [x, y, columnWidth, UTILITY_HEIGHT]);
            y += UTILITY_HEIGHT + ROW_GAP;
        }
        let plotHeight = bottom - y;
        if (plotHeight < PLOT_MIN_HEIGHT) {
            plotHeight = Math.min(PLOT_MIN_HEIGHT, area.height);
            y = bottom - plotHeight;
        }
        for (const title of plots)
            positions.set(title, [x, y, columnWidth, plotHeight]);

        this._positions = positions;
    }

    _queueReload() {
        if (this._reloadId)
            GLib.source_remove(this._reloadId);
        this._reloadId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RELOAD_DEBOUNCE_MS, () => {
            this._reloadId = 0;
            this._stationMinHeight = 0;
            this._loadLayout();
            for (const win of this._tracked.keys())
                this._schedule(win);
            return GLib.SOURCE_REMOVE;
        });
    }

    _track(win) {
        if (!win || this._tracked.has(win) || win.get_window_type() !== Meta.WindowType.NORMAL)
            return;
        const signals = [
            win.connect('notify::title', () => this._schedule(win)),
            win.connect('unmanaged', () => this._untrack(win)),
        ];
        this._tracked.set(win, {signals, timers: new Set(), asked: null});
        this._schedule(win);
    }

    _untrack(win) {
        const state = this._tracked.get(win);
        if (!state)
            return;
        for (const id of state.signals)
            win.disconnect(id);
        for (const id of state.timers)
            GLib.source_remove(id);
        this._tracked.delete(win);
    }

    _schedule(win) {
        const state = this._tracked.get(win);
        if (!state)
            return;
        for (const id of state.timers)
            GLib.source_remove(id);
        state.timers.clear();
        if (!this._positions.has(win.get_title()))
            return;
        for (const delay of APPLY_DELAYS_MS) {
            const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
                state.timers.delete(id);
                if (!this._noteRefusedHeight(win, state))
                    this._apply(win, state);
                return GLib.SOURCE_REMOVE;
            });
            state.timers.add(id);
        }
    }

    // A station window that was asked for a row's height and has settled on
    // something taller has a minimum height. Lay the stations out again
    // around it; true when that was done (every window is then rescheduled).
    _noteRefusedHeight(win, state) {
        const title = win.get_title();
        const rect = this._positions.get(title);
        if (!rect || state.asked !== rect[3] || !this._layout.stations.includes(title))
            return false;
        const actual = win.get_frame_rect().height;
        if (actual <= rect[3] || actual <= this._stationMinHeight)
            return false;
        this._stationMinHeight = actual;
        this._computePositions();
        for (const other of this._tracked.keys())
            this._schedule(other);
        return true;
    }

    _apply(win, state) {
        const rect = this._positions.get(win.get_title());
        if (!rect || win.is_fullscreen())
            return;
        state.asked = rect[3];
        // A maximized window ignores move and resize requests.
        if (win.is_maximized) {                       // GNOME 49 and later
            if (win.is_maximized())
                win.unmaximize();
        } else if (win.get_maximized()) {
            win.unmaximize(Meta.MaximizeFlags.BOTH);
        }
        const [x, y, width, height] = rect;
        // Move first, on its own: a Wayland window that answers the resize
        // with a different size (a terminal has a minimum) would otherwise
        // stay where it was.
        win.move_frame(true, x, y);
        win.move_resize_frame(true, x, y, width, height);
    }
}
