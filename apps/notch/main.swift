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
    var status: String {
        let role = ["Imp": "Implementer", "Exp": "Explorer", "Rev": "Reviewer"][label] ?? label
        return more == 0 ? role : "\(role) +\(more)"
    }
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

enum AlertKind: String, Decodable, CaseIterable {
    case needsYou = "needs-you"
    case attention
    case finished

    var title: String {
        switch self {
        case .needsYou: return "Question"
        case .attention: return "Problem"
        case .finished: return "Done"
        }
    }

    var color: Color {
        switch self {
        case .needsYou: return NotchColors.warning
        case .attention: return NotchColors.error
        case .finished: return NotchColors.success
        }
    }
}

struct Notice: Equatable, Identifiable {
    let kind: AlertKind
    let device: String
    let conversation: String
    let title: String
    let key: String
    var id: String { [device, conversation, key].joined(separator: ":") }
}

struct PlanUsage: Decodable, Identifiable {
    struct Window: Decodable {
        let usedPercent: Double
        let resetsAt: Double?
        var reset: Date? { resetsAt.map { Date(timeIntervalSince1970: $0 / 1000) } }
        var valid: Bool {
            (0...100).contains(usedPercent) && resetsAt.map { $0.isFinite && $0 > 0 } != false
        }
    }

    static let order = ["Claude", "Codex", "Gemini"]
    let plan: String
    let fiveHour: Window?
    let weekly: Window?
    var id: String { plan }
    var valid: Bool {
        Self.order.contains(plan) && (fiveHour != nil || weekly != nil)
            && fiveHour?.valid != false && weekly?.valid != false
    }
}

struct Envelope: Decodable {
    let type: String
    let sessions: [Conversation]?
    let recent: [RecentConversation]?
    let plans: [PlanUsage]?
    let sounds: Bool?
    let focused: Bool?
    let kind: AlertKind?
    let device: String?
    let conversation: String?
    let title: String?
    let key: String?
    let quiet: Bool?

    var notice: Notice? {
        guard let kind, let device, identifier(device), let conversation, identifier(conversation),
              let title, title.count <= 240, let key, validKey(key) else { return nil }
        return Notice(kind: kind, device: device, conversation: conversation, title: title, key: key)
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
    @Published var notices: [Notice] = []
    @Published var plans: [PlanUsage] = []
    @Published var popout: Notice?
    @Published var hovered = false
    @Published var gap: CGFloat = 0
    @Published var cap: CGFloat = 24
    @Published var width: CGFloat = 182
    @Published var expandedWidth: CGFloat = 410

    var active: Bool { !sessions.isEmpty || !notices.isEmpty || popout != nil }
    var recentRows: [RecentConversation] {
        let occupied = Set(sessions.map(\.id) + notices.map { $0.device + ":" + $0.conversation })
        return Array(recent.lazy.filter { !occupied.contains($0.id) }.prefix(5))
    }
    var visibleRows: Int { min(max(1, notices.count + sessions.count + recentRows.count), 8) }
    var conversationHeight: CGFloat { CGFloat(visibleRows * 27 + 8) }
    var planHeight: CGFloat { plans.isEmpty ? 0 : CGFloat(plans.count * 28 + 8) }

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
        if let notice = notices.first(where: { $0.kind == .needsYou }) { open(notice) }
        else if let notice = notices.first(where: { $0.kind == .attention }) { open(notice) }
        else if let session = sessions.first { open(session) }
        else if let notice = notices.first { open(notice) }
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
            if model.active {
                Button { model.openResting() } label: { header }.buttonStyle(.plain)
            } else {
                header
            }
            if let notice = model.popout {
                noticeRow(notice)
                    .frame(width: model.expandedWidth)
                    .transition(.opacity)
            }
            if model.hovered {
                let recent = model.recentRows
                ScrollView {
                    VStack(spacing: 0) {
                        ForEach(AlertKind.allCases, id: \.self) { kind in
                            ForEach(model.notices.filter { $0.kind == kind }) { notice in
                                noticeRow(notice)
                            }
                        }
                        ForEach(model.sessions) { entry in
                            row(entry.title) {
                                HStack(spacing: 4) {
                                    arc
                                    Text(entry.status)
                                }.accessibilityLabel("Running, " + entry.status)
                            } action: { model.open(entry) }
                        }
                        ForEach(recent) { entry in
                            row(entry.title) { EmptyView() } action: { model.open(entry) }
                        }
                        if model.notices.isEmpty && model.sessions.isEmpty && recent.isEmpty {
                            Text("No conversations").padding(.horizontal, 16)
                                .frame(maxWidth: .infinity, minHeight: 27, alignment: .leading)
                        }
                    }.padding(.vertical, 4)
                }.frame(width: model.expandedWidth, height: model.conversationHeight)
                .transition(.opacity)
                if !model.plans.isEmpty {
                    TimelineView(.periodic(from: .now, by: 1)) { context in
                        VStack(spacing: 0) {
                            ForEach(model.plans) { plan in
                                HStack(spacing: 8) {
                                    Text(plan.plan).frame(width: 56, alignment: .leading)
                                    usage("5h", spokenLabel: "5 hours", plan.fiveHour, now: context.date)
                                    usage("Week", spokenLabel: "Week", plan.weekly, now: context.date)
                                }.frame(height: 28)
                            }
                        }
                    }.font(.callout)
                        .padding(.horizontal, 16)
                        .frame(width: model.expandedWidth, height: model.planHeight, alignment: .top)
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

    @ViewBuilder
    private func usage(_ label: String, spokenLabel: String, _ window: PlanUsage.Window?, now: Date) -> some View {
        if let window {
            let left = 100 - Int(window.usedPercent.rounded())
            let fractionLeft = Double(left) / 100
            let percent = fractionLeft.formatted(.percent.precision(.fractionLength(0)))
            let time = resetTime(window.reset, now: now)
            let spokenReset = time.map { ", resets in \($0.spoken)" } ?? ""
            VStack(spacing: 4) {
                HStack(spacing: 4) {
                    Text("\(label) \(percent)")
                    Spacer(minLength: 0)
                    if let time { Text(time.short) }
                }.lineLimit(1)
                GeometryReader { geometry in
                    Rectangle().fill(NotchColors.usageTrack)
                        .overlay(alignment: .leading) {
                            Rectangle().fill(NotchColors.text)
                                .frame(width: geometry.size.width * fractionLeft)
                        }
                }.frame(height: 3)
            }.frame(maxWidth: .infinity)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("\(spokenLabel), \(left) percent left\(spokenReset)")
        } else {
            Spacer(minLength: 0).accessibilityHidden(true)
        }
    }

    private func resetTime(_ date: Date?, now: Date) -> (short: String, spoken: String)? {
        guard let date, let minutes = Int(exactly: max(0, date.timeIntervalSince(now) / 60).rounded(.down)) else { return nil }
        let hours = minutes / 60
        if hours >= 24 {
            let days = hours / 24
            let remainder = hours % 24
            return ("\(days)d \(remainder)h", "\(days) day\(days == 1 ? "" : "s") \(remainder) hour\(remainder == 1 ? "" : "s")")
        }
        let remainder = minutes % 60
        return ("\(hours)h \(remainder)m", "\(hours) hour\(hours == 1 ? "" : "s") \(remainder) minute\(remainder == 1 ? "" : "s")")
    }

    private var header: some View {
        HStack(spacing: 0) {
            HStack(spacing: 4) {
                Text("♫").accessibilityLabel("SymphonAI")
                ForEach(AlertKind.allCases, id: \.self) { kind in
                    let count = model.notices.filter { $0.kind == kind }.count
                    if count > 0 {
                        Text(String(kind.title.prefix(1)) + (count > 1 ? String(count) : ""))
                            .foregroundStyle(kind.color)
                            .accessibilityLabel("\(kind.title), \(count)")
                    }
                }
            }.frame(maxWidth: .infinity)
            Spacer(minLength: 0).frame(width: model.gap)
            HStack(spacing: 4) {
                if !model.sessions.isEmpty {
                    arc
                    if model.sessions.count > 1 { Text(String(model.sessions.count)) }
                }
            }.frame(maxWidth: .infinity)
                .accessibilityLabel("Running, \(model.sessions.count)")
        }.frame(width: model.width, height: model.cap).contentShape(Rectangle())
    }

    private var arc: some View {
        TimelineView(.animation(paused: reduceMotion)) { context in
            Circle().trim(from: 0, to: 0.72)
                .stroke(style: StrokeStyle(lineWidth: 1, lineCap: .round))
                .frame(width: 12, height: 12)
                .rotationEffect(.degrees(reduceMotion ? 0 : context.date.timeIntervalSinceReferenceDate
                    .truncatingRemainder(dividingBy: 1) * 360))
        }.accessibilityHidden(true)
    }

    private func noticeRow(_ notice: Notice) -> some View {
        row(notice.title) {
            Text(notice.kind.title).foregroundStyle(notice.kind.color)
        } action: { model.open(notice) }
    }

    private func row<Status: View>(_ title: String, @ViewBuilder status: () -> Status, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Text(title).lineLimit(1)
                Spacer(minLength: 0)
                status().fixedSize(horizontal: true, vertical: false)
            }.padding(.horizontal, 16)
                .frame(minHeight: 27)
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
    private let panel = NotchPanel(contentRect: CGRect(x: 0, y: 0, width: 480, height: 416),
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
    private var focused = true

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
        case "plan-usage":
            guard let plans = envelope.plans, plans.count <= PlanUsage.order.count,
                  plans.allSatisfy(\.valid), Set(plans.map(\.id)).count == plans.count else { return }
            model.plans = PlanUsage.order.compactMap { name in plans.first { $0.plan == name } }
        case "preferences":
            if let value = envelope.sounds { sounds = value }
        case "focus":
            if let value = envelope.focused { focused = value }
        case "alert":
            guard let notice = envelope.notice else { return }
            let existing = model.notices.firstIndex {
                $0.kind == notice.kind && $0.device == notice.device && $0.conversation == notice.conversation
                    && (notice.kind != .needsYou || $0.key == notice.key)
            }
            if let existing {
                let previous = model.notices[existing]
                model.notices[existing] = notice
                if previous.id == notice.id { break }
                queued.removeAll { $0.id == previous.id }
                if model.popout?.id == previous.id { model.popout = nil }
            } else if notice.kind == .needsYou {
                model.notices.append(notice)
            } else {
                model.notices.insert(notice, at: 0)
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
            model.notices.removeAll(where: matches)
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
        guard panel.isVisible, !reduceMotion, let from else {
            mask.removeAnimation(forKey: "path")
            return
        }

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
        let frame = screen.frame
        let left = screen.auxiliaryTopLeftArea
        let right = screen.auxiliaryTopRightArea
        let builtIn = display.map { CGDisplayIsBuiltin($0) != 0 } ?? false
        let gap = builtIn && screen.safeAreaInsets.top > 0 ? max(0, (right?.minX ?? frame.midX) - (left?.maxX ?? frame.midX)) : 0
        let center = gap > 0 ? (left!.maxX + right!.minX) / 2 : frame.midX
        let cap = max(22, gap > 0 ? screen.safeAreaInsets.top : NSStatusBar.system.thickness)
        let maxWidth = min(frame.width, panel.frame.width - 20)
        let width = min(maxWidth, gap > 0 ? gap + 150 : 182)
        let expandedWidth = min(maxWidth, max(width, 410))
        let origin = CGPoint(x: center - panel.frame.width / 2, y: frame.maxY - panel.frame.height)
        if panel.frame.origin != origin { panel.setFrameOrigin(origin) }
        if model.gap != gap { model.gap = gap }
        if model.cap != cap { model.cap = cap }
        if model.width != width { model.width = width }
        if model.expandedWidth != expandedWidth { model.expandedWidth = expandedWidth }

        let tucked = CGSize(width: gap > 0 ? gap : width, height: 0)
        if focused {
            if model.popout != nil { model.popout = nil }
            if model.hovered { model.hovered = false }
            pointerLeftAt = nil
            panel.ignoresMouseEvents = true
            resizeIsland(to: tucked, radius: 0)
            if panel.isVisible && mask.animation(forKey: "path") == nil { panel.orderOut(nil) }
            return
        }
        let revealing = !panel.isVisible
        if revealing {
            resizeIsland(to: tucked, radius: 0)
            panel.orderFrontRegardless()
        }
        if model.popout != nil && now >= expires { model.popout = nil }
        if model.popout == nil && !queued.isEmpty {
            let notice = queued.removeFirst()
            model.popout = notice
            expires = now.addingTimeInterval(4)
            if sounds && notice.kind != .finished { NSSound(named: "Tink")?.play() }
        }

        let mouse = NSEvent.mouseLocation
        let local = CGPoint(x: mouse.x - origin.x, y: mouse.y - origin.y)
        let currentPath = mask.presentation()?.path ?? mask.path
        let restingPath = islandPath(size: CGSize(width: width, height: cap), radius: 12)
        let hoverPath = revealing ? restingPath : currentPath ?? restingPath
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
        let bodyHeight = (model.hovered ? model.conversationHeight + model.planHeight : 0)
            + (model.popout == nil ? 0 : 27)
        resizeIsland(to: CGSize(width: expanded ? expandedWidth : width, height: cap + bodyHeight), radius: expanded ? 22 : 12)
        let hitPath = mask.presentation()?.path ?? mask.path
        panel.ignoresMouseEvents = hitPath?.contains(local) != true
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
