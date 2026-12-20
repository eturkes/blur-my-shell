// Native GJS tests: no Shell session, settings writes, or display connection.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import System from 'system';

const root = Gio.File.new_for_uri(import.meta.url).get_parent().get_parent();
const tests = [];
function test(name, callback) { tests.push([name, callback]); }
function assert(condition, message) { if (!condition) throw new Error(message); }
function equal(actual, expected, message) {
    assert(actual === expected, `${message}: expected ${expected}, got ${actual}`);
}

// Evaluate production class methods, replacing only their imported dependencies.
// Rendering factories are stubbed below; scheduling and styling methods remain real.
function loadClass(path, name, dependencies) {
    const [, bytes] = root.resolve_relative_path(path).load_contents(null);
    const source = new TextDecoder().decode(bytes)
        .replace(/^import\s+[\s\S]*?;\s*$/gm, '')
        .replace(/^export\s+/gm, '');
    return new Function(...Object.keys(dependencies), `${source}\nreturn ${name};`)
        (...Object.values(dependencies));
}

class Actor {
    constructor() { this.classes = new Set(); this.visible = false; this.opacity = 255; }
    add_style_class_name(name) { this.classes.add(name); }
    remove_style_class_name(name) { this.classes.delete(name); }
    has_style_class_name(name) { return this.classes.has(name); }
    get_children() { return []; }
    get_style() { return this.style ?? null; }
    set_style(style) { this.style = style; }
    show() { this.visible = true; }
    hide() { this.visible = false; }
    destroy() { this.destroyed = true; }
    remove_all_transitions() {}
    ease({opacity, onComplete}) { this.opacity = opacity; onComplete?.(); }
}

class Connections {
    constructor() { this.records = new Map(); this.nextId = 1; }
    connect(object, signals, handler) {
        const ids = (Array.isArray(signals) ? signals : [signals]).map(signal => {
            const id = this.nextId++;
            const records = this.records.get(object) ?? [];
            records.push({id, signal, handler});
            this.records.set(object, records);
            return id;
        });
        return Array.isArray(signals) ? ids : ids[0];
    }
    emit(object, signal, ...args) {
        for (const record of [...(this.records.get(object) ?? [])]) {
            if (record.signal === signal)
                record.handler(object, ...args);
        }
    }
    disconnect_all_for(object) { this.records.delete(object); }
    disconnect_all() { this.records.clear(); }
    get size() { return [...this.records.values()].reduce((sum, ids) => sum + ids.length, 0); }
}

test('dynamic opacity keeps focused transient ancestors opaque', () => {
    const ApplicationsBlur = loadClass('src/components/applications/index.js',
        'ApplicationsBlur', {});
    const component = Object.create(ApplicationsBlur.prototype);
    component.settings = {applications: {DYNAMIC_OPACITY: true, OPACITY: 180,
        UNBLUR_WHEN_FULLSCREEN: false, BLUR_ON_OVERVIEW: false}};
    component.overview_visible = false;
    component.window_opacity = {set(actor, opacity) { actor.opacity = opacity; }};
    const window = parent => ({
        blur_actor: new Actor(), actor: new Actor(),
        get_transient_for() { return parent; },
        get_compositor_private() { return this.actor; },
        showing_on_its_workspace() { return true; },
    });
    const parent = window(null), dialog = window(parent), nested = window(dialog);
    const unrelated = window(null);
    component.meta_windows = new Set([parent, dialog, nested, unrelated]);

    component.set_focus_for_window(nested);
    for (const active of [parent, dialog, nested]) {
        equal(active.blur_actor.visible, false, 'focused chain must not blur');
        equal(active.actor.opacity, 255, 'focused chain must be opaque');
    }
    equal(unrelated.blur_actor.visible, true, 'unrelated window remains blurred');
    equal(unrelated.actor.opacity, 180, 'unrelated window remains translucent');

    component.set_focus_for_window(unrelated);
    equal(parent.blur_actor.visible, true, 'former parent regains blur');
    equal(parent.actor.opacity, 180, 'former parent regains opacity setting');
    component.settings.applications.DYNAMIC_OPACITY = false;
    component.set_focus_for_window(dialog);
    equal(parent.blur_actor.visible, true, 'disabled dynamic opacity preserves blur');
    component.settings.applications.DYNAMIC_OPACITY = true;
    component.set_focus_for_window(null);
    equal(parent.blur_actor.visible, true, 'no focus preserves blur');
});

function panelFixture(light, count) {
    const idles = new Map();
    let nextId = 1;
    const Main = {
        panel: new Actor(), uiGroup: new Actor(), extensionManager: {extensions: new Map(), lookup(uuid) { return this.extensions.get(uuid); }},
        layoutManager: {}, sessionMode: {hasWindows: false},
        overview: {visible: false, _overview: {controls: {
            _stateAdjustment: {value: 0, getStateTransitionParams() {
                return {currentState: 0, initialState: 0, finalState: 0};
            }},
            _appDisplay: {visible: false},
            _workspacesDisplay: {_workspacesViews: []},
        }}},
    };
    const panels = Array.from({length: count}, (_, i) => i === 0 ? Main.panel : new Actor());
    for (const panel of panels) {
        panel.get_stage = () => true;
        panel.mapped = true;
    }
    const global = {
        dashToPanel: {panels: panels.map(panel => ({panel}))},
        display: {}, window_group: {}, window_manager: {},
        compositor: {get_laters: () => ({
            add(_priority, callback) { const id = nextId++; idles.set(id, callback); return id; },
            remove(id) { idles.delete(id); },
        })},
    };
    const deps = {Main, global, GLib: {SOURCE_REMOVE: false},
        Meta: {LaterType: {BEFORE_REDRAW: 0}}, Connections};
    deps.is_extension_active = loadClass('src/conveniences/extensions.js', 'is_extension_active', {Main});
    const PanelDiscovery = loadClass('src/components/panel/panel_discovery.js', 'PanelDiscovery', deps);
    const styles = loadClass('src/components/panel/panel_style.js',
        '{update_light_text, set_panel_style_class, overview_aware_style, panel_corners_follow_proximity, set_overview_transition, proximity_mode, ProximityMode, unblurred_away_from_windows, hides_blur, unblurred_style}', {
            getRoundedCorners: () => ({}), get_component_style: value => value,
        });
    const backgrounds = loadClass('src/components/panel/panel_background.js',
        '{fade_panel_background, reset_panel_background_fade}', {
            ANIMATION_TIME: 0, Clutter: {AnimationMode: {EASE_OUT_QUAD: 0}},
        });
    const overview = loadClass('src/components/panel/overview_background.js',
        '{DynamicPanelOverview, in_app_grid}', {...deps, hides_blur: styles.hides_blur,
            ControlsState: {HIDDEN: 0, WINDOW_PICKER: 1}});
    const PanelBlur = loadClass('src/components/panel/index.js', 'PanelBlur', {
        ...deps, ...styles, ...backgrounds, ...overview, PanelDiscovery, connect_system_style_changes() {},
    });
    const connections = new Connections();
    const settings = {
        panel: {FORCE_LIGHT_TEXT: light, BLUR: true, UNBLUR_IN_OVERVIEW: false,
            OVERRIDE_BACKGROUND: false, OVERRIDE_BACKGROUND_DYNAMICALLY: false},
        dash_to_panel: {BLUR_ORIGINAL_PANEL: true}, hidetopbar: {COMPATIBILITY: false}, settings: {},
    };
    const component = new PanelBlur(connections, settings, {}, {enabled: false});
    // Replace GPU allocation only; discovery, visibility, styles, and cleanup stay real.
    component.blur_panel = panel => {
        component.actors_list.push({
            widgets: {panel, panel_box: Main.uiGroup, background: new Actor(), background_group: new Actor()},
            signal_records: [], pipeline: {destroy() {}, set_straight_corners() {}, set_content_opacity() {}}, bg_manager: {destroy() {}},
        });
        component.update_visibility();
    };
    return {component, connections, Main, global, pending: () => idles.size, drain() {
        let remaining = 20;
        while (idles.size) {
            assert(--remaining > 0, 'panel scheduled an endless idle loop');
            const [id, callback] = idles.entries().next().value;
            idles.delete(id);
            callback();
        }
    }};
}

for (const light of [false, true]) {
    for (const count of [1, 3]) {
        test(`deferred DTP: force-light=${light}, panels=${count}`, () => {
            const fixture = panelFixture(light, count);
            const {component, connections, Main} = fixture;
            component.enable();
            equal(component.actors_list.length, 0, 'creation must remain deferred');
            fixture.drain();
            equal(component.actors_list.length, count, 'each DTP panel is created once');
            equal(Main.uiGroup.has_style_class_name('panel-light-text'), light,
                'light-text preference must apply after deferred panel creation');
            const connectionCount = connections.size;
            component.discovery.blur_dtp_panels();
            fixture.drain();
            equal(component.actors_list.length, count, 'repeat notification must not duplicate panels');
            equal(connections.size, connectionCount, 'repeat notification must not duplicate signals');
            component.disable();
            equal(Main.uiGroup.has_style_class_name('panel-light-text'), false, 'disable clears style');
            equal(connections.size, 0, 'disable disconnects signals');
        });
    }
}

test('deferred DTP: disable before idle must not resurrect panels', () => {
    const fixture = panelFixture(true, 3);
    fixture.component.enable();
    fixture.component.disable();
    fixture.drain();
    equal(fixture.component.actors_list.length, 0, 'disabled component must not create actors');
    equal(fixture.connections.size, 0, 'disabled component must not reconnect signals');
    equal(fixture.Main.uiGroup.has_style_class_name('panel-light-text'), false, 'disabled style');
});

for (const [uuid, state, accepted] of [
    ['dash-to-panel@eturkes.com', 1, true],
    ['dash-to-panel@jderose9.github.com', 1, true],
    ['other-extension@example.com', 1, false],
    ['dash-to-panel@eturkes.com', 2, false],
]) {
    test(`DTP activation identity: ${uuid}, state=${state}`, () => {
        const fixture = panelFixture(true, 1);
        const {component, connections, Main, global} = fixture;
        let refreshes = 0;
        component.discovery.blur_existing_panels = () => refreshes++;
        component.enable();
        // Simulate DTP appearing after BMS startup, as in the original regression.
        connections.disconnect_all_for(global.dashToPanel);
        component.discovery.dash_to_panel = null;
        refreshes = 0;
        Main.extensionManager.extensions.set(uuid, {uuid, state});
        connections.emit(Main.extensionManager, 'extension-state-changed', {uuid, state});
        equal(refreshes, accepted ? 1 : 0, 'only active DTP identities refresh panel blur');
        const panelListeners = connections.records.get(global.dashToPanel) ?? [];
        equal(panelListeners.filter(record => record.signal === 'panels-created').length,
            accepted ? 1 : 0, 'active DTP must reconnect panel recreation notifications');
        component.disable();
    });
}

test('silent DTP rebase: detached wrapper remap restores every panel', () => {
    const fixture = panelFixture(true, 1);
    const {component, connections, Main, global} = fixture;
    component.enable();
    fixture.drain();
    const previousDtp = global.dashToPanel;

    // DTP reparents Main.panel before rooting its new wrapper. Shell's temporary
    // extension rebase replaces the DTP emitter without an activation signal.
    const wrapper = new Actor();
    let wrapperOnStage = false;
    wrapper.get_stage = () => wrapperOnStage;
    Main.panel.get_parent = () => wrapper;
    Main.panel.get_stage = () => wrapper.get_stage();
    Main.panel.mapped = false;
    connections.emit(Main.panel, 'parent-set');
    equal(component.actors_list.length, 0, 'detached panel must release the old blur');
    equal(Main.uiGroup.has_style_class_name('panel-light-text'), false, 'old style is removed');

    const secondaryPanels = [new Actor(), new Actor()];
    for (const panel of secondaryPanels) panel.get_stage = () => true;
    global.dashToPanel = {panels: [Main.panel, ...secondaryPanels].map(panel => ({panel}))};
    wrapperOnStage = true;
    Main.panel.mapped = true;
    connections.emit(Main.panel, 'notify::mapped');
    fixture.drain();

    equal(Main.panel.get_parent(), wrapper, 'rooting must not require another parent-set');
    equal(component.actors_list.length, 3, 'remap must discover all replacement panels');
    equal(Main.uiGroup.has_style_class_name('panel-light-text'), true, 'remap must restore light text');
    equal(connections.records.has(previousDtp), false, 'old DTP emitter must disconnect');
    equal(component.discovery.dash_to_panel, global.dashToPanel, 'discovery must track the new emitter');
    component.disable();
});

test('silent DTP rebase: unmap leaves discovery unchanged', () => {
    const fixture = panelFixture(true, 1);
    const {component, connections, Main, global} = fixture;
    component.enable();
    fixture.drain();
    const previousDtp = global.dashToPanel;
    global.dashToPanel = {panels: []};
    Main.panel.mapped = false;
    connections.emit(Main.panel, 'notify::mapped');
    equal(component.discovery.dash_to_panel, previousDtp, 'unmap must not reconcile a detached tree');
    equal(connections.records.has(global.dashToPanel), false, 'unmap must not connect a new emitter');
    equal(fixture.pending(), 0, 'unmap must not schedule discovery');
    component.disable();
});

test('silent DTP rebase: remaps coalesce and reconnect panel notifications', () => {
    const fixture = panelFixture(true, 1);
    const {component, connections, Main, global} = fixture;
    component.enable();
    fixture.drain();
    global.dashToPanel = {panels: [{panel: Main.panel}]};
    connections.emit(Main.panel, 'notify::mapped');
    connections.emit(Main.panel, 'notify::mapped');
    equal(fixture.pending(), 1, 'repeated maps must share a pending discovery');
    equal((connections.records.get(global.dashToPanel) ?? [])
        .filter(record => record.signal === 'panels-created').length, 1,
    'replacement emitter must have one listener');
    fixture.drain();
    equal(component.actors_list.length, 1, 'remap must not duplicate existing panels');

    const secondary = new Actor();
    secondary.get_stage = () => true;
    global.dashToPanel.panels.push({panel: secondary});
    connections.emit(global.dashToPanel, 'panels-created');
    fixture.drain();
    equal(component.actors_list.length, 2, 'replacement emitter must discover later panels');
    component.disable();
});

test('silent DTP rebase: teardown cancels remap discovery and signals', () => {
    const fixture = panelFixture(true, 1);
    const {component, connections, Main, global} = fixture;
    component.enable();
    fixture.drain();
    global.dashToPanel = {panels: [{panel: Main.panel}]};
    connections.emit(Main.panel, 'notify::mapped');
    equal(fixture.pending(), 1, 'remap must queue replacement discovery');
    component.disable();
    equal(fixture.pending(), 0, 'disable must cancel pending remap discovery');
    connections.emit(Main.panel, 'notify::mapped');
    connections.emit(global.dashToPanel, 'panels-created');
    fixture.drain();
    equal(component.actors_list.length, 0, 'disabled component must not recreate panels');
    equal(connections.size, 0, 'disable must disconnect remap and emitter signals');
    equal(Main.uiGroup.has_style_class_name('panel-light-text'), false, 'disable must retain native text styling');
});

const PopupBlurSurface = loadClass('src/components/popup/surface/blur_surface.js', 'PopupBlurSurface', {
    St, OPT_IN_STYLE_CLASS: 'bms-popup-blur-target',
    has_style_class: (actor, name) => actor.classes.has(name),
    has_any_style_class: (actor, classes) => classes.some(c => actor.classes.has(c)),
});
function popupFixture({alpha = 255, opacity = 255, override = false, gradient = St.GradientType.NONE,
    image = null, borderImage = null, kind = 'popup-menu-content', staticBlur = true} = {}) {
    const target = new Actor();
    target.classes.add(kind);
    target.opacity = opacity;
    target.get_theme_node = () => ({
        get_background_color: () => ({alpha}),
        get_background_gradient: () => [gradient, null, null],
        get_background_image: () => image,
        get_border_image: () => borderImage,
    });
    const surface = Object.create(PopupBlurSurface.prototype);
    const actor = new Actor();
    const geometry = {width: 200, height: 100};
    Object.assign(surface, {
        actor, blur_actor: actor, target, root_actor: target,
        settings: {popup: {OVERRIDE_BACKGROUND: override}}, static_blur: staticBlur,
        style: {has_any_style_class: (subject, classes) => classes.some(c => subject.classes.has(c))},
        static_actor: {background_group: {},
            has_opacity: value => actor.opacity === value,
            set_opacity: value => actor.opacity = value},
        fade: {get_opacity: () => opacity, set_opacity: value => actor.opacity = value},
        pipeline: {set_opacity_factor() {}},
        transitions: {get_state: () => ({geometry: false, running: false}), complete_state: s => s},
        placement: {
            get_surface_geometry: () => geometry,
            get_unclipped_monitor_surface_geometry: () => geometry,
            has_surface_geometry_changed: () => false,
            has_valid_geometry: () => true,
            update_surface_geometry: () => true,
            prepare_visible_geometry: () => true,
            hide() {},
        },
        is_visible: () => true,
        set_actor_position() {}, queue_repaint() {}, queue_transition_update() {},
    });
    return surface;
}

test('removed popup opt-in destroys even an opaque surface', () => {
    const surface = popupFixture();
    let destroyed = false;
    surface.opted_in = true;
    surface.request_destroy = () => destroyed = true;
    surface.update();
    equal(destroyed, true, 'removed opt-in must destroy the surface');
});

for (const kind of ['popup-menu-content', 'quick-settings', 'osd-window', 'notification-banner']) {
    for (const opacity of [255, 96]) {
        test(`opaque native ${kind}, actor opacity=${opacity}: no blur underlay`, () => {
            const surface = popupFixture({kind, opacity});
            surface.update();
            equal(surface.actor.visible, false, 'opaque native surface must not acquire a halo');
        });
    }
}

for (const [name, options] of [
    ['translucent theme', {alpha: 128}],
    ['transparent theme', {alpha: 0}],
    ['explicit BMS override', {override: true}],
    ['gradient theme', {gradient: St.GradientType.VERTICAL}],
    ['background image', {image: {}}],
    ['border image', {borderImage: {}}],
]) {
    test(`popup retains blur: ${name}`, () => {
        const surface = popupFixture(options);
        surface.update();
        equal(surface.actor.visible, true, 'other popup styling must retain its blur');
    });
}

if (ARGV.length && (ARGV.length !== 2 || ARGV[0] !== '--stylesheet')) {
    printerr('Usage: gjs -m tests/regressions.js [--stylesheet PATH]');
    System.exit(2);
}
const cssPath = ARGV[1] ?? 'src/stylesheet.css';
const stylesheet = GLib.path_is_absolute(cssPath)
    ? Gio.File.new_for_path(cssPath) : root.resolve_relative_path(cssPath);
const competing = root.resolve_relative_path('tests/fixtures/competing-theme.css');
for (const bmsFirst of [false, true]) {
    test(`native St cascade: BMS loaded ${bmsFirst ? 'first' : 'last'}`, () => {
        const context = new St.ThemeContext();
        const theme = new St.Theme();
        for (const file of bmsFirst ? [stylesheet, competing] : [competing, stylesheet])
            theme.load_stylesheet(file);
        const node = (parent, id, classes, pseudo = null) => St.ThemeNode.new(
            context, parent, theme, St.Widget.$gtype, id, classes, pseudo, '');
        const ui = node(null, null, 'panel-light-text overview-components-transparent');
        const panel = node(ui, 'panel', null);
        const button = node(panel, null, 'panel-button');
        equal(button.get_foreground_color().to_string(), '#f6f5f4ff', 'panel text color');
        const tile = node(ui, null, 'overview-tile', 'hover');
        equal(tile.get_background_color().to_string(), '#e6e6e614', 'overview hover translucency');
    });
}

// Interaction-state regressions must not depend on stylesheet load order.
for (const bmsFirst of [false, true]) {
    const order = bmsFirst ? 'first' : 'last';
    function fixture() {
        const context = new St.ThemeContext();
        const theme = new St.Theme();
        for (const file of bmsFirst ? [stylesheet, competing] : [competing, stylesheet])
            theme.load_stylesheet(file);
        return (parent, id, classes, pseudo = null, type = St.Widget.$gtype) =>
            St.ThemeNode.new(context, parent, theme, type, id, classes, pseudo, '');
    }
    test(`panel states stay light in overview: BMS loaded ${order}`, () => {
        const node = fixture();
        const ui = node(null, null, 'panel-light-text');
        for (const panelState of [null, 'overview']) {
            const panel = node(ui, 'panel', null, panelState);
            for (const state of [null, 'hover', 'focus', 'active', 'checked', 'active hover', 'checked hover', 'focus hover']) {
                for (const [classes, color] of [
                    ['panel-button', '#f6f5f4ff'],
                    ['panel-button clock-display', '#f6f5f4ff'],
                    ['panel-button screen-recording-indicator', '#f6f5f4ff'],
                    ['panel-button screen-sharing-indicator', '#282828ff'],
                ]) {
                    const button = node(panel, null, classes, state);
                    equal(button.get_foreground_color().to_string(), color, `${panelState}/${state}/${classes}`);
                    equal(node(button, null, 'system-status-icon').get_foreground_color().to_string(), color,
                        'status icon inherits the indicator foreground');
                }
                const activities = node(panel, 'panelActivities', 'panel-button', state);
                equal(node(activities, null, 'workspace-dot').get_background_color().to_string(), '#f6f5f4ff',
                    'workspace indicator stays light');
            }
            equal(node(panel, null, 'privacy-indicator').get_foreground_color().to_string(), '#e66100ff',
                'privacy indicator keeps its warning color');
        }
    });
    test(`search result focus rings stay local: BMS loaded ${order}`, () => {
        const node = fixture();
        for (const variant of ['transparent', 'light', 'dark']) {
            const ui = node(null, null, `overview-components-${variant}`);
            const results = node(ui, 'searchResults', null);
            for (const state of ['focus', 'focus hover', 'focus active']) {
                for (const kind of ['overview-tile', 'grid-search-result', 'list-search-result', 'search-provider-icon']) {
                    const result = node(results, null, kind, state);
                    equal(result.get_box_shadow(), null, `${variant}/${kind}/${state} has no ring`);
                    if (result.get_background_color().alpha === 0)
                        throw new Error(`${variant}/${kind}/${state} lost its focus highlight`);
                }
            }
            const appGrid = node(ui, 'appDisplay', null);
            if (!node(appGrid, null, 'overview-tile', 'focus').get_box_shadow())
                throw new Error('app grid focus ring must remain unchanged');
            if (!node(ui, null, 'search-entry', 'focus').get_box_shadow())
                throw new Error('search entry focus ring must remain unchanged');
        }
    });
    test(`app-grid labels stay light: BMS loaded ${order}`, () => {
        const node = fixture();
        const ui = node(null, null, 'overview-components-light');
        const overview = node(ui, 'overviewGroup', null);
        const scroll = node(overview, null, 'apps-scroll-view');
        const grid = node(scroll, 'appDisplay', null);
        for (const state of [null, 'hover', 'focus', 'active', 'selected', 'highlighted', 'checked', 'drop']) {
            const tile = node(grid, null, 'overview-tile', state);
            const label = node(tile, null, null, null, St.Label.$gtype);
            equal(label.get_foreground_color().to_string(), '#ffffffe6',
                `${state ?? 'normal'} app label`);
        }
        const folder = node(grid, null, 'overview-tile app-folder');
        equal(node(folder, null, null, null, St.Label.$gtype).get_foreground_color().to_string(),
            '#000000d9', 'unhighlighted folder label keeps its light-card contrast');
    });
    test(`search app labels follow highlight: BMS loaded ${order}`, () => {
        const node = fixture();
        const ui = node(null, null, 'overview-components-light');
        const overview = node(ui, 'overviewGroup', null);
        const section = node(overview, null, 'search-section');
        const content = node(section, null, 'search-section-content');
        for (const kind of ['overview-tile', 'grid-search-result']) {
            for (const state of [null, 'hover', 'focus', 'active', 'selected', 'highlighted', 'checked', 'drop']) {
                const tile = node(content, null, kind, state);
                const label = node(tile, null, null, null, St.Label.$gtype);
                const color = state ? '#000000d9' : '#ffffffe6';
                equal(tile.get_foreground_color().to_string(), color, `${kind}/${state ?? 'normal'} tile`);
                equal(label.get_foreground_color().to_string(), color, `${kind}/${state ?? 'normal'} label`);
            }
        }
    });
    test(`search status text stays light: BMS loaded ${order}`, () => {
        const node = fixture();
        for (const variant of [null, 'transparent', 'light', 'dark']) {
            const ui = node(null, null, variant ? `overview-components-${variant}` : null);
            const overview = node(ui, 'overviewGroup', null);
            const status = node(overview, null, 'search-statusbox');
            const label = node(status, null, 'search-statustext', null, St.Label.$gtype);
            const spinner = node(status, null, null);
            const icon = node(status, null, null, null, St.Icon.$gtype);
            for (const [part, actor] of [['text', label], ['spinner', spinner], ['icon', icon]])
                equal(actor.get_foreground_color().to_string(), '#fafafbcc', `${variant ?? 'unstyled'} ${part}`);
        }
    });
    test(`search colors match surface style: BMS loaded ${order}`, () => {
        const node = fixture();
        for (const variant of ['transparent', 'light', 'dark']) {
            for (const onEntry of [false, true]) {
                const ui = node(null, null, onEntry ? null : `overview-components-${variant}`);
                for (const state of [null, 'hover', 'focus', 'focus hover']) {
                    const classes = onEntry ? `search-entry overview-components-${variant}` : 'search-entry';
                    const entry = node(ui, null, classes, state);
                    const foreground = variant === 'light' ? '#000000d9' : '#ffffffff';
                    const hintColor = variant === 'light' ? '#000000a6' : '#ffffffb3';
                    equal(entry.get_foreground_color().to_string(), foreground, `${variant}/${state} text`);
                    equal(entry.get_color('caret-color').to_string(), foreground, `${variant}/${state} caret`);
                    equal(entry.get_color('selected-color').to_string(), foreground, `${variant}/${state} selection`);
                    const hint = node(entry, null, 'hint-text', null, St.Label.$gtype);
                    equal(hint.get_foreground_color().to_string(), hintColor, `${variant} placeholder contrast`);
                }
            }
        }
    });
}

let failed = 0;
for (const [name, callback] of tests) {
    try {
        callback();
        print(`PASS ${name}`);
    } catch (error) {
        failed++;
        printerr(`FAIL ${name}: ${error.message}`);
    }
}
print(`${tests.length - failed}/${tests.length} checks passed; ${failed} failed`);
// Report assertion status explicitly. Standalone St.ThemeContext can emit a
// backend-disconnect diagnostic at teardown; see tests/README.md.
System.exit(failed ? 1 : 0);
