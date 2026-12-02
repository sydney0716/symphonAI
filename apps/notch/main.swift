import AppKit
import SwiftUI

struct Conversation: Decodable, Identifiable, Equatable {
    let device: String
    let deviceName: String?
    let conversation: String
    let title: String
    let label: String
    let more: Int
    let activeAt: Double
    var id: String { device + ":" + conversation }
    var status: String { more == 0 ? label : "\(label) +\(more)" }
    var valid: Bool {
        identifier(device) && identifier(conversation) && title.count <= 240
            && deviceName.map { $0.count <= 80 } != false
            && ["Leader", "Imp", "Exp", "Rev"].contains(label)
            && (0...1000).contains(more) && activeAt.isFinite && activeAt >= 0
    }
}

struct RecentConversation: Decodable, Identifiable {
    let device: String
    let deviceName: String
    let conversation: String
    let title: String
    let updatedAt: Double
    var id: String { device + ":" + conversation }
    var valid: Bool {
        identifier(device) && identifier(conversation) && title.count <= 240
            && deviceName.count <= 80 && updatedAt.isFinite && updatedAt >= 0
    }
}

func identifier(_ value: String) -> Bool {
    value.range(of: "^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$", options: .regularExpression) != nil
}

enum AlertKind: String, Decodable {
    case finished
    case needsYou = "needs-you"
    case attention

    var color: Color {
        switch self {
        case .finished: return NotchColors.done
        case .needsYou: return NotchColors.warning
        case .attention: return NotchColors.error
        }
    }
}

struct Notice: Equatable, Identifiable {
    let kind: AlertKind
    let device: String
    let deviceName: String?
    let conversation: String
    let title: String
    let label: String
    let key: String
    var id: String { [device, conversation, key].joined(separator: ":") }
    var heading: String {
        switch kind {
        case .finished: return label + " finished"
        case .needsYou: return "Needs you"
        case .attention: return "Needs attention"
        }
    }
}

struct Envelope: Decodable {
    let type: String
    let sessions: [Conversation]?
    let recent: [RecentConversation]?
    let sounds: Bool?
    let kind: AlertKind?
    let device: String?
    let deviceName: String?
    let conversation: String?
    let title: String?
    let label: String?
    let key: String?
    let quiet: Bool?

    var notice: Notice? {
        guard let kind, let device, identifier(device), let conversation, identifier(conversation),
              let title, title.count <= 240, let label, label.count <= 40, let key, validKey(key),
              deviceName.map({ $0.count <= 80 }) != false else { return nil }
        return Notice(kind: kind, device: device, deviceName: deviceName, conversation: conversation,
                      title: title, label: label, key: key)
    }
}

func validKey(_ value: String) -> Bool {
    value.range(of: "^[A-Za-z0-9_-]{1,220}$", options: .regularExpression) != nil
}

struct OpenMessage: Encodable {
    let type = "open"
    let device: String
    let conversation: String
    let key: String?
}

@MainActor final class IslandModel: ObservableObject {
    @Published var sessions: [Conversation] = []
    @Published var recent: [RecentConversation] = []
    @Published var waiting: [Notice] = []
    @Published var finished: [Notice] = []
    @Published var popout: Notice?
    @Published var hovered = false
    @Published var gap: CGFloat = 0
    @Published var cap: CGFloat = 24
    @Published var width: CGFloat = 182
    @Published var expandedWidth: CGFloat = 410

    var active: Bool { !sessions.isEmpty || !waiting.isEmpty || !finished.isEmpty || popout != nil }
    var recentRows: [RecentConversation] {
        let occupied = Set(sessions.map(\.id) + (waiting + finished).map { $0.device + ":" + $0.conversation })
        return Array(recent.lazy.filter { !occupied.contains($0.id) }.prefix(5))
    }
    var visibleRows: Int { min(max(1, waiting.count + finished.count + sessions.count + recentRows.count), 8) }

    func open(_ session: Conversation) {
        open(device: session.device, conversation: session.conversation, key: nil)
    }

    func open(_ notice: Notice) {
        open(device: notice.device, conversation: notice.conversation, key: notice.key)
    }

    func open(_ recent: RecentConversation) {
        open(device: recent.device, conversation: recent.conversation, key: nil)
    }

    func openResting() {
        if let notice = waiting.first { open(notice) }
        else if let session = sessions.first { open(session) }
        else if let notice = finished.first { open(notice) }
        else if let notice = popout { open(notice) }
    }

    private func open(device: String, conversation: String, key: String?) {
        let message = OpenMessage(device: device, conversation: conversation, key: key)
        guard let encoded = try? JSONEncoder().encode(message) else { return }
        FileHandle.standardOutput.write(encoded + Data([10]))
    }
}

struct IslandView: View {
    @ObservedObject var model: IslandModel
    @Environment(\.accessibilityReduceMotion) var reduceMotion

    var body: some View {
        VStack(spacing: 0) {
            if model.active || model.hovered {
                if model.active {
                    Button { model.openResting() } label: { header }.buttonStyle(.plain)
                } else {
                    header
                }
                if let notice = model.popout {
                    row(Text(notice.heading).foregroundColor(notice.kind.color) + Text(" · " + notice.title)) { model.open(notice) }
                        .frame(width: model.expandedWidth)
                        .transition(.opacity)
                }
                if model.hovered {
                    let recent = model.recentRows
                    ScrollView {
                        VStack(spacing: 0) {
                            ForEach(model.waiting) { notice in
                                row(Text("\(notice.deviceName ?? notice.device) · \(notice.title) · ")
                                    + Text("Needs you").foregroundColor(NotchColors.warning)) { model.open(notice) }
                            }
                            ForEach(model.finished) { notice in
                                row(Text("\(notice.deviceName ?? notice.device) · \(notice.title) · ")
                                    + Text("Finished").foregroundColor(NotchColors.done)) { model.open(notice) }
                            }
                            ForEach(model.sessions) { entry in
                                row(Text("\(entry.deviceName ?? entry.device) · \(entry.title) · \(entry.status)")) { model.open(entry) }
                            }
                            ForEach(recent) { entry in
                                row(Text("\(entry.deviceName) · \(entry.title)")) { model.open(entry) }
                            }
                            if model.waiting.isEmpty && model.finished.isEmpty && model.sessions.isEmpty && recent.isEmpty {
                                Text("No conversations").padding(.horizontal, 14)
                                    .frame(maxWidth: .infinity, minHeight: 27, alignment: .leading)
                            }
                        }.padding(.vertical, 4)
                    }.frame(width: model.expandedWidth, height: CGFloat(model.visibleRows * 27 + 8))
                    .transition(.opacity)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .font(.system(size: 12, weight: .medium)).foregroundStyle(NotchColors.text)
        .animation(reduceMotion ? nil : .easeOut(duration: model.hovered ? 0.34 : 0.16), value: model.hovered)
        .animation(reduceMotion ? nil : .easeOut(duration: model.popout == nil ? 0.16 : 0.34), value: model.popout)
        .preferredColorScheme(.dark)
    }

    private var header: some View {
        HStack(spacing: 0) {
            HStack(spacing: 3) {
                Text("♫  \(model.sessions.count)")
                if !model.finished.isEmpty { badge(model.finished.count, color: NotchColors.done) }
            }.frame(maxWidth: .infinity)
            Spacer(minLength: 0).frame(width: model.gap)
            HStack(spacing: 3) {
                Text(model.sessions.first?.status ?? model.waiting.first?.heading ?? "").lineLimit(1)
                if !model.waiting.isEmpty { badge(model.waiting.count, color: NotchColors.warning) }
            }.frame(maxWidth: .infinity)
        }.frame(width: model.width, height: model.cap).contentShape(Rectangle())
    }

    private func badge(_ count: Int, color: Color) -> some View {
        Text(String(count)).font(.system(size: 9, weight: .semibold))
            .padding(.horizontal, 4).padding(.vertical, 2)
            .background(NotchColors.badge, in: Capsule())
            .foregroundStyle(color)
    }

    private func row(_ title: Text, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            title.foregroundStyle(NotchColors.text).lineLimit(1).padding(.horizontal, 14)
                .frame(maxWidth: .infinity, minHeight: 27, alignment: .leading)
                .contentShape(Rectangle())
        }.buttonStyle(.plain)
    }
}

final class IslandHostingView: NSHostingView<IslandView> {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

final class NotchPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
}

private extension NSScreen {
    var displayID: CGDirectDisplayID? {
        (deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value
    }
}

@MainActor final class Island: NSObject, NSApplicationDelegate {
    private let model = IslandModel()
    private let panel = NotchPanel(contentRect: CGRect(x: 0, y: 0, width: 480, height: 360),
                                   styleMask: [.borderless, .nonactivatingPanel],
                                   backing: .buffered, defer: true)
    private let mask = CAShapeLayer()
    private var islandSize = CGSize.zero
    private var islandRadius: CGFloat = 0
    private var pointerLeftAt: Date?
    private var timer: Timer?
    private var lastCheck = Date.distantPast
    private var checkedDisplay: CGDirectDisplayID?
    private var fullscreen = false
    // AppKit's full-screen presentation flag describes the active app, not a display's Space.
    private let displaySpaces: (() -> [[String: Any]]?)? = {
        guard let handle = dlopen(nil, RTLD_LAZY) else { return nil }
        defer { dlclose(handle) }
        guard let connection = dlsym(handle, "CGSMainConnectionID"),
              let copy = dlsym(handle, "CGSCopyManagedDisplaySpaces") else { return nil }
        let getConnection = unsafeBitCast(connection, to: (@convention(c) () -> Int32).self)
        let copySpaces = unsafeBitCast(copy, to: (@convention(c) (Int32) -> Unmanaged<CFArray>?).self)
        return { copySpaces(getConnection())?.takeRetainedValue() as? [[String: Any]] }
    }()
    private var queued: [Notice] = []
    private var expires = Date.distantPast
    private var sounds = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        panel.title = "SymphonAI Notch"
        panel.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.mainMenuWindow)) + 3)
        panel.collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]
        panel.backgroundColor = .clear
        panel.isOpaque = false
        panel.hasShadow = false
        panel.hidesOnDeactivate = false
        panel.ignoresMouseEvents = true
        let surface = NSView(frame: CGRect(origin: .zero, size: panel.frame.size))
        surface.wantsLayer = true
        surface.layer?.backgroundColor = NSColor.black.cgColor
        mask.frame = surface.bounds
        surface.layer?.mask = mask
        let hosting = IslandHostingView(rootView: IslandView(model: model))
        hosting.frame = surface.bounds
        hosting.autoresizingMask = [.width, .height]
        surface.addSubview(hosting)
        panel.contentView = surface
        timer = Timer(timeInterval: 1 / 30, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.refresh() }
        }
        if let timer { RunLoop.main.add(timer, forMode: .common) }
        refresh()
    }

    func receive(_ envelope: Envelope) {
        switch envelope.type {
        case "state":
            let recent = envelope.recent ?? []
            guard let sessions = envelope.sessions, sessions.count <= 256, sessions.allSatisfy(\.valid),
                  Set(sessions.map(\.id)).count == sessions.count,
                  recent.count <= 256, recent.allSatisfy(\.valid), Set(recent.map(\.id)).count == recent.count else { return }
            model.sessions = sessions.sorted { $0.activeAt > $1.activeAt }
            model.recent = recent.sorted { $0.updatedAt > $1.updatedAt }
        case "preferences":
            if let value = envelope.sounds { sounds = value }
        case "alert":
            guard let notice = envelope.notice else { return }
            if notice.kind == .needsYou {
                if let existing = model.waiting.firstIndex(where: { $0.id == notice.id }) {
                    model.waiting[existing] = notice
                    break
                }
                model.waiting.append(notice)
            }
            if notice.kind == .finished {
                if let existing = model.finished.firstIndex(where: { $0.device == notice.device && $0.conversation == notice.conversation }) {
                    let previous = model.finished.remove(at: existing)
                    model.finished.insert(notice, at: 0)
                    if previous.id == notice.id { break }
                    queued.removeAll { $0.id == previous.id }
                    if model.popout?.id == previous.id { model.popout = nil }
                } else {
                    model.finished.insert(notice, at: 0)
                }
            }
            if envelope.quiet != true && model.popout?.id != notice.id && !queued.contains(where: { $0.id == notice.id }) {
                queued.append(notice)
            }
        case "clear":
            guard let conversation = envelope.conversation, identifier(conversation),
                  envelope.device.map(identifier) != false, envelope.key.map(validKey) != false else { return }
            let matches: (Notice) -> Bool = { notice in
                notice.conversation == conversation && (envelope.device == nil || notice.device == envelope.device)
                    && (envelope.key == nil || notice.key == envelope.key)
            }
            model.waiting.removeAll(where: matches)
            model.finished.removeAll(where: matches)
            queued.removeAll(where: matches)
            if let notice = model.popout, matches(notice) { model.popout = nil }
        default: return
        }
        refresh()
    }

    private func isFullscreenSpace(on display: CGDirectDisplayID) -> Bool {
        guard let spaces = displaySpaces?(),
              let uuid = CGDisplayCreateUUIDFromDisplayID(display)?.takeRetainedValue() else { return false }
        let identifier = CFUUIDCreateString(nil, uuid) as String
        let screen = spaces.first { $0["Display Identifier"] as? String == identifier }
            ?? spaces.first { $0["Display Identifier"] as? String == "Main" }
        let current = screen?["Current Space"] as? [String: Any]
        return current?["type"] as? Int == 4
    }

    private func islandPath(size: CGSize, radius: CGFloat) -> CGPath {
        let left = (mask.bounds.width - size.width) / 2
        let right = left + size.width
        let top = mask.bounds.height
        let bottom = top - size.height
        let radius = min(radius, size.width / 2, size.height / 2)
        let path = CGMutablePath()
        path.move(to: CGPoint(x: left, y: top))
        path.addLine(to: CGPoint(x: right, y: top))
        path.addLine(to: CGPoint(x: right, y: bottom + radius))
        path.addQuadCurve(to: CGPoint(x: right - radius, y: bottom), control: CGPoint(x: right, y: bottom))
        path.addLine(to: CGPoint(x: left + radius, y: bottom))
        path.addQuadCurve(to: CGPoint(x: left, y: bottom + radius), control: CGPoint(x: left, y: bottom))
        path.closeSubpath()
        return path
    }

    private func resizeIsland(to size: CGSize, radius: CGFloat) {
        let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        if reduceMotion, mask.animation(forKey: "path") != nil { mask.removeAnimation(forKey: "path") }
        guard islandSize != size || islandRadius != radius else { return }
        let from = mask.presentation()?.path ?? mask.path
        let to = islandPath(size: size, radius: radius)
        let growing = size.height > islandSize.height || size.width > islandSize.width
        islandSize = size
        islandRadius = radius
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        mask.path = to
        CATransaction.commit()
        guard !reduceMotion, let from else { return }

        let animation: CABasicAnimation
        if growing {
            let spring = CASpringAnimation(keyPath: "path")
            let frequency = 2 * CGFloat.pi / 0.5
            spring.stiffness = frequency * frequency
            spring.damping = 2 * 0.72 * frequency
            spring.duration = spring.settlingDuration
            animation = spring
        } else {
            animation = CABasicAnimation(keyPath: "path")
            animation.duration = 0.34
            animation.timingFunction = CAMediaTimingFunction(controlPoints: 0.45, 0, 0.2, 1)
        }
        animation.fromValue = from
        animation.toValue = to
        mask.add(animation, forKey: "path")
    }

    private func refresh() {
        let screens = NSScreen.screens
        let screen = screens.first { screen in
            screen.displayID.map { CGDisplayIsBuiltin($0) == 0 } ?? false
        } ?? screens.first
        let display = screen?.displayID
        let now = Date()
        let recentCutoff = (now.timeIntervalSince1970 - 2 * 60 * 60) * 1000
        if let oldest = model.recent.last, oldest.updatedAt < recentCutoff {
            model.recent.removeAll { $0.updatedAt < recentCutoff }
        }
        if display != checkedDisplay || now.timeIntervalSince(lastCheck) > 0.2 {
            checkedDisplay = display
            lastCheck = now
            fullscreen = display.map { isFullscreenSpace(on: $0) } ?? false
        }
        guard !fullscreen, let screen else {
            if model.popout != nil { model.popout = nil }
            if panel.isVisible { panel.orderOut(nil) }
            if model.hovered { model.hovered = false }
            pointerLeftAt = nil
            return
        }
        if model.popout != nil && now >= expires { model.popout = nil }
        if model.popout == nil && !queued.isEmpty {
            let notice = queued.removeFirst()
            model.popout = notice
            expires = now.addingTimeInterval(4)
            if sounds && notice.kind != .finished { NSSound(named: "Tink")?.play() }
        }
        let frame = screen.frame
        let left = screen.auxiliaryTopLeftArea
        let right = screen.auxiliaryTopRightArea
        let builtIn = display.map { CGDisplayIsBuiltin($0) != 0 } ?? false
        let gap = builtIn && screen.safeAreaInsets.top > 0 ? max(0, (right?.minX ?? frame.midX) - (left?.maxX ?? frame.midX)) : 0
        let center = gap > 0 ? (left!.maxX + right!.minX) / 2 : frame.midX
        let cap = max(22, gap > 0 ? screen.safeAreaInsets.top : NSStatusBar.system.thickness)
        let maxWidth = min(frame.width, panel.frame.width - 20)
        let width = min(maxWidth, (gap > 0 ? gap + 150 : 182)
            + (model.waiting.isEmpty ? 0 : 38) + (model.finished.isEmpty ? 0 : 38))
        let expandedWidth = min(maxWidth, max(width, 410))
        let origin = CGPoint(x: center - panel.frame.width / 2, y: frame.maxY - panel.frame.height)
        if panel.frame.origin != origin { panel.setFrameOrigin(origin) }
        if model.gap != gap { model.gap = gap }
        if model.cap != cap { model.cap = cap }
        if model.width != width { model.width = width }
        if model.expandedWidth != expandedWidth { model.expandedWidth = expandedWidth }

        let mouse = NSEvent.mouseLocation
        let local = CGPoint(x: mouse.x - origin.x, y: mouse.y - origin.y)
        let currentPath = mask.presentation()?.path ?? mask.path
        let restingPath = islandPath(size: CGSize(width: width, height: cap), radius: 12)
        let hoverPath = currentPath.flatMap { $0.boundingBoxOfPath.height > 0 ? $0 : nil } ?? restingPath
        let insideHoverArea = hoverPath.boundingBoxOfPath.insetBy(dx: -6, dy: -6).contains(local)
            && (hoverPath.contains(local)
                || hoverPath.copy(strokingWithWidth: 12, lineCap: .round, lineJoin: .round, miterLimit: 0).contains(local))
        if insideHoverArea {
            pointerLeftAt = nil
            if !model.hovered { model.hovered = true }
        } else if model.hovered {
            if let leftAt = pointerLeftAt {
                if now.timeIntervalSince(leftAt) >= 0.6 { model.hovered = false }
            } else {
                pointerLeftAt = now
            }
        }

        let expanded = model.hovered || model.popout != nil
        let bodyHeight = (model.hovered ? CGFloat(model.visibleRows * 27 + 8) : 0)
            + (model.popout == nil ? 0 : 27)
        let height = model.active || expanded ? cap + bodyHeight : 0
        resizeIsland(to: CGSize(width: expanded ? expandedWidth : width, height: height), radius: expanded ? 22 : 12)
        let hitPath = mask.presentation()?.path ?? mask.path
        panel.ignoresMouseEvents = hitPath?.contains(local) != true
        if !panel.isVisible { panel.orderFrontRegardless() }
    }
}

MainActor.assumeIsolated {
    let app = NSApplication.shared
    let island = Island()
    app.delegate = island
    app.setActivationPolicy(.accessory)
    DispatchQueue.global(qos: .utility).async {
        var pending = Data()
        var dropping = false
        while true {
            let bytes = FileHandle.standardInput.availableData
            if bytes.isEmpty { break }
            for byte in bytes {
                if byte == 10 {
                    if !dropping, let envelope = try? JSONDecoder().decode(Envelope.self, from: pending) {
                        DispatchQueue.main.async { island.receive(envelope) }
                    }
                    pending.removeAll(keepingCapacity: true)
                    dropping = false
                } else if !dropping {
                    pending.append(byte)
                    if pending.count > 1_048_576 { dropping = true }
                }
            }
        }
        DispatchQueue.main.async { app.terminate(nil) }
    }
    app.run()
}
