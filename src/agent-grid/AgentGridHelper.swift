// Built by cdp-toolkit on first use: swiftc -O -o <cache>/agent-grid-helper AgentGridHelper.swift
//
// Overlay window for cdp-toolkit's opt-in "agent grid". A parent process streams JPEG frames of
// browser tabs over newline-delimited JSON on stdin; this draws them as tiles in a transparent
// panel. Events go back on stdout. Only AppKit, Carbon and Foundation are used.
//
// Why each panel flag is set:
//   Focus:        activationPolicy .accessory (no Dock icon, not in Cmd+Tab); styleMask
//                 .nonactivatingPanel + canBecomeKey/Main == false; shown only via
//                 orderFrontRegardless(). We never activate the app or make the panel key.
//   Click-through: ignoresMouseEvents = true, so every click reaches the apps underneath.
//   Transparency: isOpaque = false, clear background, no shadow (only tiles are drawn).
//   Always on top: level .statusBar, hidesOnDeactivate = false (we are never "active").
//   Spaces:       .canJoinAllSpaces + .stationary (follows you across Spaces and stays put during
//                 Mission Control), .fullScreenAuxiliary (may sit over full-screen apps),
//                 .ignoresCycle (skipped by window cycling).
//
// Usage: agent-grid-helper [--hotkey ctrl+opt+cmd+g] [--no-hotkey]

import AppKit
import Carbon
import Foundation

// MARK: - Output (stdout, one JSON object per line, flushed)

func emit(_ obj: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]) else { return }
    var line = data
    line.append(0x0A)
    FileHandle.standardOutput.write(line)  // unbuffered write(2): flushed per line
}

func warn(_ msg: String) {
    FileHandle.standardError.write(Data(("agent-grid-helper: " + msg + "\n").utf8))
}

// MARK: - Panel

final class OverlayPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    init(frame: NSRect) {
        super.init(contentRect: frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        ignoresMouseEvents = true
        hidesOnDeactivate = false
        level = .statusBar
        collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]
        isReleasedWhenClosed = false
    }
}

/// Container with a top-left origin, so tile rects from the protocol are used as-is.
final class FlippedView: NSView {
    override var isFlipped: Bool { true }
}

/// One tile: black aspect-fit image, 1px border, rounded corners, 18px caption strip at the bottom.
final class TileView: NSView {
    let imageLayer = CALayer()
    let captionBox = NSView()
    let captionLabel = NSTextField(labelWithString: "")
    static let captionHeight: CGFloat = 18

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        guard let root = layer else { return }
        root.backgroundColor = NSColor.black.cgColor
        root.borderColor = NSColor(white: 1, alpha: 0.25).cgColor
        root.borderWidth = 1
        root.cornerRadius = 4
        root.masksToBounds = true

        imageLayer.contentsGravity = .resizeAspect
        imageLayer.magnificationFilter = .linear
        imageLayer.minificationFilter = .trilinear
        root.addSublayer(imageLayer)

        captionBox.wantsLayer = true
        captionBox.layer?.backgroundColor = NSColor(white: 0, alpha: 0.6).cgColor
        captionLabel.font = NSFont.systemFont(ofSize: 11)
        captionLabel.textColor = .white
        captionLabel.lineBreakMode = .byTruncatingTail
        captionLabel.maximumNumberOfLines = 1
        captionLabel.cell?.usesSingleLineMode = true
        captionLabel.drawsBackground = false
        captionBox.addSubview(captionLabel)
        addSubview(captionBox)
        relayout()
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func layout() {
        super.layout()
        relayout()
    }

    func relayout() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        imageLayer.frame = bounds
        imageLayer.contentsScale = window?.backingScaleFactor ?? 2
        CATransaction.commit()
        // Non-flipped: y = 0 is the bottom edge.
        captionBox.frame = NSRect(x: 0, y: 0, width: bounds.width, height: TileView.captionHeight)
        let lh = ceil(captionLabel.intrinsicContentSize.height)
        captionLabel.frame = NSRect(x: 5, y: max(0, (TileView.captionHeight - lh) / 2),
                                    width: max(0, bounds.width - 10), height: lh)
    }

    func setCaption(_ text: String) {
        captionLabel.stringValue = text
        relayout()
    }

    func setImage(_ image: CGImage) {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        imageLayer.contents = image
        CATransaction.commit()
    }
}

// MARK: - Controller (main thread only)

final class GridController {
    let panel: OverlayPanel
    let container = FlippedView()
    var tiles: [String: TileView] = [:]
    var visible = false

    static func targetFrame() -> NSRect {
        (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
    }

    init() {
        let frame = GridController.targetFrame()
        panel = OverlayPanel(frame: frame)
        container.frame = NSRect(origin: .zero, size: frame.size)
        container.autoresizingMask = [.width, .height]
        container.wantsLayer = true
        panel.contentView = container
    }

    var screenInfo: [String: Any] { ["w": panel.frame.width, "h": panel.frame.height] }
    var scale: CGFloat { panel.backingScaleFactor }

    func num(_ v: Any?) -> CGFloat? { (v as? NSNumber).map { CGFloat(truncating: $0) } }

    func applyLayout(_ list: [[String: Any]]) {
        var next: [String: TileView] = [:]
        for t in list {
            guard let id = t["id"] as? String, let x = num(t["x"]), let y = num(t["y"]),
                  let w = num(t["w"]), let h = num(t["h"]), w > 0, h > 0 else {
                warn("layout: skipping tile with missing or invalid fields")
                continue
            }
            let view = tiles[id] ?? next[id] ?? {
                let v = TileView(frame: .zero)
                container.addSubview(v)
                return v
            }()
            view.frame = NSRect(x: x, y: y, width: w, height: h)  // container is flipped: top-left origin
            view.setCaption(t["caption"] as? String ?? "")
            next[id] = view
        }
        for (id, view) in tiles where next[id] == nil { view.removeFromSuperview() }
        tiles = next
    }

    func applyFrame(id: String, jpeg: String) {
        guard let tile = tiles[id] else { return }  // unknown ids are ignored
        guard let data = Data(base64Encoded: jpeg, options: .ignoreUnknownCharacters),
              let rep = NSBitmapImageRep(data: data), let cg = rep.cgImage else {
            warn("frame: undecodable JPEG for tile \(id)")
            return
        }
        tile.setImage(cg)
    }

    func setVisible(_ want: Bool, source: String) {
        guard want != visible else { return }
        visible = want
        if want { panel.orderFrontRegardless() } else { panel.orderOut(nil) }
        emit(["t": "visibility", "visible": want, "source": source])
    }

    func screenChanged() {
        panel.setFrame(GridController.targetFrame(), display: true)
        emit(["t": "screen", "screen": screenInfo, "scale": scale])
    }

    func handle(_ obj: [String: Any]) {
        switch obj["t"] as? String {
        case "layout":
            guard let tiles = obj["tiles"] as? [[String: Any]] else { return warn("layout: 'tiles' is not an array") }
            applyLayout(tiles)
        case "frame":
            guard let id = obj["id"] as? String, let jpeg = obj["jpeg"] as? String else { return warn("frame: missing id or jpeg") }
            applyFrame(id: id, jpeg: jpeg)
        case "show": setVisible(true, source: "command")
        case "hide": setVisible(false, source: "command")
        case "quit": exit(0)
        default: warn("unknown message type: \(String(describing: obj["t"]))")
        }
    }
}

// MARK: - Hotkey (Carbon; needs no Accessibility permission)

let keyCodes: [Character: Int] = [
    "a": kVK_ANSI_A, "b": kVK_ANSI_B, "c": kVK_ANSI_C, "d": kVK_ANSI_D, "e": kVK_ANSI_E, "f": kVK_ANSI_F,
    "g": kVK_ANSI_G, "h": kVK_ANSI_H, "i": kVK_ANSI_I, "j": kVK_ANSI_J, "k": kVK_ANSI_K, "l": kVK_ANSI_L,
    "m": kVK_ANSI_M, "n": kVK_ANSI_N, "o": kVK_ANSI_O, "p": kVK_ANSI_P, "q": kVK_ANSI_Q, "r": kVK_ANSI_R,
    "s": kVK_ANSI_S, "t": kVK_ANSI_T, "u": kVK_ANSI_U, "v": kVK_ANSI_V, "w": kVK_ANSI_W, "x": kVK_ANSI_X,
    "y": kVK_ANSI_Y, "z": kVK_ANSI_Z,
    "0": kVK_ANSI_0, "1": kVK_ANSI_1, "2": kVK_ANSI_2, "3": kVK_ANSI_3, "4": kVK_ANSI_4,
    "5": kVK_ANSI_5, "6": kVK_ANSI_6, "7": kVK_ANSI_7, "8": kVK_ANSI_8, "9": kVK_ANSI_9,
]

func parseHotkey(_ spec: String) -> (key: UInt32, mods: UInt32)? {
    var mods: UInt32 = 0
    var key: UInt32?
    for part in spec.lowercased().split(separator: "+").map({ $0.trimmingCharacters(in: .whitespaces) }) {
        switch part {
        case "ctrl", "control": mods |= UInt32(controlKey)
        case "opt", "alt", "option": mods |= UInt32(optionKey)
        case "cmd", "command": mods |= UInt32(cmdKey)
        case "shift": mods |= UInt32(shiftKey)
        default:
            guard part.count == 1, let c = part.first, let code = keyCodes[c], key == nil else { return nil }
            key = UInt32(code)
        }
    }
    guard let k = key, mods != 0 else { return nil }
    return (k, mods)
}

var hotkeyAction: (() -> Void)?

func registerHotkey(_ spec: String) {
    guard let hk = parseHotkey(spec) else { return warn("bad --hotkey '\(spec)'; hotkey disabled") }
    var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
    let status = InstallEventHandler(GetApplicationEventTarget(), { _, _, _ in
        DispatchQueue.main.async { hotkeyAction?() }
        return noErr
    }, 1, &spec, nil, nil)
    guard status == noErr else { return warn("InstallEventHandler failed: \(status)") }
    var ref: EventHotKeyRef?
    let id = EventHotKeyID(signature: OSType(0x4147_5244), id: 1)  // 'AGRD'
    let reg = RegisterEventHotKey(hk.key, hk.mods, id, GetApplicationEventTarget(), 0, &ref)
    if reg != noErr { warn("RegisterEventHotKey failed: \(reg) (combination taken?)") }
}

// MARK: - Main

let args = CommandLine.arguments
var hotkeySpec = "ctrl+opt+cmd+g"
if let i = args.firstIndex(of: "--hotkey"), i + 1 < args.count { hotkeySpec = args[i + 1] }
let useHotkey = !args.contains("--no-hotkey")

let app = NSApplication.shared
app.setActivationPolicy(.accessory)

let controller = GridController()

if useHotkey {
    hotkeyAction = { controller.setVisible(!controller.visible, source: "hotkey") }
    registerHotkey(hotkeySpec)
}

NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification,
                                       object: nil, queue: .main) { _ in controller.screenChanged() }

// stdin reader: background thread, hops to main for all UI work. EOF exits 0.
let reader = Thread {
    while let line = readLine(strippingNewline: true) {
        if line.trimmingCharacters(in: .whitespaces).isEmpty { continue }
        guard let data = line.data(using: .utf8),
              let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            warn("malformed line ignored")
            continue
        }
        DispatchQueue.main.async { controller.handle(obj) }
    }
    DispatchQueue.main.async { exit(0) }
}
reader.stackSize = 1 << 22

// Panel exists (hidden); announce readiness once the run loop is up so no message is lost.
emit(["t": "ready", "screen": controller.screenInfo, "scale": controller.scale, "window": controller.panel.windowNumber])
reader.start()
app.run()
