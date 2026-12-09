import SwiftUI

private enum Cheer {
    static func text(_ key: String, _ args: CVarArg...) -> String {
        let format = Bundle.main.localizedString(forKey: key, value: nil, table: "Celebrations")
        return String(format: format, locale: Locale.current, arguments: args)
    }
}

struct Celebration: Decodable, Identifiable {
    let id, pet, name, day: String
    let treat, quests, compact: Bool
    let level: Int?
    let points, days, hearts: Int
    let receipt_id: String?

    var title: String {
        if treat { return Cheer.text("served", name) }
        if quests { return Cheer.text("quests") }
        return Cheer.text("leveled", name)
    }
    var detail: String {
        var lines: [String] = []
        if let level { lines.append(GrowthText.format("bondUp", name, level)) }
        if quests { lines.append(Cheer.text("claim")) }
        if treat { lines.append(Cheer.text(receipt_id == nil ? "preparing" : "ready")) }
        return lines.joined(separator: "\n")
    }
}

extension Park {
    func acknowledge(_ event: Celebration) {
        guard let owner = profile?.id else { return }
        celebrated.insert(event.id)
        Task {
            guard await client.userID == owner else { return }
            let _: Empty? = try? await client.request(.celebrateSeen, id: event.id, body: payload())
        }
    }
}

// Drawn in SwiftUI so the character remains sharp at large text and display sizes.
struct CelebrationTurtle: View {
    var lifted: Bool
    private let moss = Color(red: 0.12, green: 0.39, blue: 0.27)
    private let mint = Color(red: 0.55, green: 0.84, blue: 0.45)
    var body: some View {
        ZStack {
            Ellipse().fill(moss.opacity(0.13)).frame(width: lifted ? 78 : 108, height: 14).offset(y: 62)
            ForEach(0..<2) { i in
                Image(systemName: "sparkle").font(.system(size: i == 0 ? 26 : 17,weight:.bold))
                    .foregroundStyle(.orange).offset(x: i == 0 ? -66 : 67, y: lifted ? -52 : -36)
            }
            ZStack {
                ForEach([-1, 1],id: \.self) { side in
                    Capsule().fill(moss).frame(width: 25, height: 34).offset(x: CGFloat(24 * side), y: 42)
                    Capsule().fill(mint).frame(width: 22, height: 46)
                        .rotationEffect(.degrees(Double(side) * (lifted ? 38 : -40)))
                        .offset(x: CGFloat(side * 48), y: lifted ? 1 : 19)
                }
                Ellipse().fill(moss).frame(width: 90,height: 80).offset(y: 17)
                Ellipse().fill(Color(red:1,green:0.86,blue:0.45)).frame(width: 67,height: 62).offset(y: 21)
                Image(systemName:"heart.fill").font(.title2).foregroundStyle(.orange).offset(y:24)
                RoundedRectangle(cornerRadius:35).fill(mint).frame(width: 100,height: 74).offset(y: -24)
                ForEach([-1, 1],id: \.self) { side in
                    Capsule().fill(moss).frame(width: 8,height: 13).offset(x: CGFloat(21 * side),y:-29)
                    Ellipse().fill(Color.pink.opacity(0.32)).frame(width: 14,height: 8).offset(x:CGFloat(32 * side),y:-15)
                }
                Path { path in
                    path.move(to: CGPoint(x: 0, y: 0))
                    path.addQuadCurve(to: CGPoint(x: 18, y: 0), control: CGPoint(x: 9, y: 12))
                }.stroke(moss,style: StrokeStyle(lineWidth: 3,lineCap:.round)).frame(width:18,height:8).offset(y:-14)
            }.rotationEffect(.degrees(lifted ? -6 : 0)).offset(y:lifted ? -12 : 0)
        }.frame(width:174,height:162).accessibilityHidden(true)
    }
}

private struct CelebrationCard: View {
    let event: Celebration
    let proceed: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduced
    @ScaledMetric(relativeTo: .largeTitle) private var titleSize: CGFloat = 40
    @State private var step = 0
    var body: some View {
        VStack(spacing: 18) {
            VStack(spacing: 14) {
                CelebrationTurtle(lifted: step > 0)
                Text(event.title).font(.system(size:titleSize,weight:.heavy,design:.rounded))
                Text(event.detail).font(.headline).foregroundStyle(.secondary)
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 8) { gains }
                    VStack(spacing: 8) { gains }
                }
            }.contentShape(Rectangle()).onTapGesture { proceed() }
            Button(action: proceed) {
                Text(Cheer.text("continue")).font(.headline)
                    .frame(maxWidth:.infinity,minHeight:44)
            }.buttonStyle(.borderedProminent).controlSize(.large)
            ShareLink(item: String(localized: "brand.name") + " · " + event.title) {
                Label(GrowthText.name("share"),systemImage:"square.and.arrow.up").frame(minHeight:44)
            }
        }.multilineTextAlignment(.center)
        .task(id:event.id) {
            guard !reduced else {step = 4; return}
            for i in 1...4 {
                guard !Task.isCancelled else {return}
                withAnimation(.bouncy(duration:0.5)) { step = i }
                try? await Task.sleep(for:.milliseconds(i == 1 ? 210 : 110))
            }
        }
        #if os(iOS)
        .sensoryFeedback(.success, trigger: step == 2) { _,value in value && !reduced }
        #endif
    }
    @ViewBuilder private var gains: some View {
        gain(2, "heart.fill", .pink, "points", "+\(event.points)")
        gain(3, "sun.max.fill", .orange, "days", "\(event.days)")
        gain(4, "heart.circle.fill", .teal, "balance", "\(event.hearts)")
    }
    private func gain(_ index: Int, _ symbol: String, _ color: Color, _ key: String, _ value: String) -> some View {
        VStack(spacing:6) {
            Image(systemName:symbol).font(.title2).foregroundStyle(color).accessibilityHidden(true)
            Text(value).font(.title2.bold()).monospacedDigit()
            Text(Cheer.text(key)).font(.caption.bold()).fixedSize(horizontal:true,vertical:true)
        }.padding(10).frame(maxWidth:.infinity).background(color.opacity(0.12),in:.rect(cornerRadius:18))
            .accessibilityElement(children:.combine)
            .rotation3DEffect(.degrees(step >= index || reduced ? 0 : 85),axis:(x:0,y:1,z:0))
            .opacity(step >= index || reduced ? 1 : 0)
    }
}

struct GrowthMilestones: ViewModifier {
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    @State private var full: Celebration?
    @State private var banner: Celebration?
    @State private var serial = 0
    private var key: String {
        "\(park.profile?.id ?? "")/\(park.celebrationRevision)/\(park.onboardingPresented)/\(park.offline)/\(phase == .active)/\(serial)"
    }
    func body(content: Content) -> some View {
        content
            .onChange(of:park.profile?.id) { _,_ in full=nil; banner=nil }
            .overlay(alignment:.top) {
                if let banner {
                    Button { self.banner=nil; serial += 1 } label:{
                        Label(banner.title,systemImage:"sparkles").font(.headline).padding()
                            .background(.regularMaterial,in:.rect(cornerRadius:18))
                    }.padding().task(id:banner.id) {
                        try? await Task.sleep(for:.seconds(3))
                        guard !Task.isCancelled else {return}
                        self.banner=nil; serial += 1
                    }
                }
            }
            #if os(iOS)
            .fullScreenCover(item:$full,onDismiss:{serial += 1},content:present)
            #else
            .sheet(item:$full,onDismiss:{serial += 1},content:present)
            #endif
            .task(id:key) {
                guard phase == .active, !park.offline, !park.onboardingPresented, full == nil, banner == nil,
                      let owner = park.profile?.id, park.growth != nil else {return}
                let page: Items<Celebration>? = try? await park.client.request(.celebrations)
                guard !Task.isCancelled, owner == park.profile?.id, !park.onboardingPresented,
                    let event = page?.items.first(where:{ !park.celebrated.contains($0.id) }) else {return}
                if event.compact { banner=event; park.acknowledge(event) }
                else { full=event }
            }
    }
    private func present(_ event:Celebration) -> some View {
        ZStack {
            Color.clear.contentShape(Rectangle()).ignoresSafeArea().onTapGesture {full=nil}
            ScrollView {
                CelebrationCard(event:event) {full=nil}.padding(24)
            }.scrollBounceBehavior(.basedOnSize)
        }.safeAreaInset(edge:.top) {
            HStack {Spacer(); Button(Cheer.text("skip")) {full=nil}.padding(.horizontal).frame(minHeight:44)}
        }.onAppear { park.acknowledge(event) }
    }
}
