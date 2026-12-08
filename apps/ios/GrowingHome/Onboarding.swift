import SwiftUI
import AVKit

private func hello(_ key: String, _ args: CVarArg...) -> String {
    let template = NSLocalizedString(key, tableName: "Onboarding", comment: "")
    return args.isEmpty ? template : String(format: template, arguments: args)
}

struct OnboardingHost: ViewModifier {
    @Environment(Park.self) private var park
    @AppStorage(OnboardingState.storageKey) private var archive = Data()
    @AppStorage("gh.onboarding.introduced") private var introduced = false
    private var identity: String {
        [park.profile?.id ?? "", String(park.profile?.guest == true),
         String(park.offline), String(park.parkPath.isEmpty), String(park.selectedTab)].joined(separator: "/")
    }
    private func presentIfNeeded() {
        guard let profile = park.profile else { park.onboardingPresented = false; return }
        let saved = OnboardingState.restore(archive, owner: profile.id, guest: profile.guest)
        guard !park.onboardingPresented else {
            if saved == nil || !park.parkPath.isEmpty {
                if var flow = saved { flow.pause(); archive = flow.encoded() }
                park.onboardingPresented = false
            }
            return
        }
        guard !park.offline, park.parkPath.isEmpty, park.selectedTab == 0 else { return }
        if let saved {
            if !saved.paused { park.onboardingPresented = true }
        } else if !introduced {
            introduced = true
            if profile.guest {
                archive = OnboardingState(owner: profile.id).encoded()
                park.onboardingPresented = true
            }
        }
    }
    @ViewBuilder private var journey: some View {
        if let profile = park.profile, let saved = OnboardingState.restore(archive, owner: profile.id, guest: profile.guest) {
            OnboardingJourney(initial: saved, archive: $archive)
                .id(profile.id)
                .interactiveDismissDisabled()
        } else {
            ProgressView().task { park.onboardingPresented = false }
        }
    }
    func body(content: Content) -> some View {
        @Bindable var park = park
        return content
            .task(id: identity) { presentIfNeeded() }
            #if os(iOS)
            .fullScreenCover(isPresented: $park.onboardingPresented) { journey }
            #else
            .sheet(isPresented: $park.onboardingPresented) { journey.frame(minWidth: 400, minHeight: 620) }
            #endif
    }
}

struct OnboardingResume: View {
    @Environment(Park.self) private var park
    @AppStorage(OnboardingState.storageKey) private var archive = Data()
    var body: some View {
        if let profile = park.profile, !park.offline,
           let saved = OnboardingState.restore(archive, owner: profile.id, guest: profile.guest), saved.paused {
            Button { park.onboardingPresented = true } label: {
                HStack(spacing: 12) {
                    Image(systemName: "tortoise.fill").font(.title)
                    VStack(alignment: .leading, spacing: 4) {
                        Text(hello("resume")).font(.headline)
                        Text(hello("progress", saved.step.rawValue)).font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    Image(systemName: "arrow.right")
                }.padding(16).background(.green.opacity(0.10), in: .rect(cornerRadius: 20))
            }.buttonStyle(.plain)
        }
    }
}

private struct OnboardingJourney: View {
    @Binding var archive: Data
    @State private var flow: OnboardingState
    @Environment(Park.self) private var park
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var species = ""
    @State private var email = ""
    @State private var code = ""
    @State private var password = ""
    @State private var nickname = ""
    @State private var age = ""
    @State private var terms = false
    @State private var busy = false
    @State private var feedback = ""
    @State private var showCertificate = false
    @FocusState private var focus: Input?
    private enum Input { case email, code, nickname, age, password }

    init(initial: OnboardingState, archive: Binding<Data>) {
        _archive = archive
        var active = initial
        active.resume()
        _flow = State(initialValue: active)
    }
    private var resident: Resident? { park.pets.first { $0.id == flow.pet } }
    private var certificate: Certificate? { park.certificates.first { $0.pet == flow.pet } }
    private var candidates: [OnboardingState.Candidate] {
        park.pets.filter { $0.aquatic?.active != false }.map { .init(id: $0.id, species: $0.species, health: $0.health, available: $0.available) }
    }
    private var choices: [String] {
        Array(Set(candidates.filter { $0.health == "active" }.map(\.species))).sorted()
    }
    private var recommended: String? { OnboardingState.recommendation(candidates, species: species) }
    private var address: String { email.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
    private var validEmail: Bool {
        address.utf16.count <= 254 &&
            address.range(of: #"^[^@\s]+@[^@\s]+\.[^@\s]+$"#, options: .regularExpression) != nil
    }
    private var name: String { nickname.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var canRegister: Bool {
        (2...20).contains(name.utf16.count) && (8...128).contains(password.utf16.count) &&
        (13...120).contains(Int(age) ?? 0) && terms && code.count == 6
    }
    private func leave(completed: Bool = false, account: Bool = false) {
        guard !busy else { return }
        if completed { flow.finish() } else { flow.pause() }
        archive = completed ? Data() : flow.encoded()
        park.onboardingPresented = false
        if account { park.selectedTab = 4 }
        else if completed {
            park.selectedTab = 0
            park.parkPath = []
            Task { await park.refreshGrowth() }
        }
    }
    private func goBack() {
        if flow.step == .details || flow.step == .code { code = "" }
        feedback = ""
        flow.back()
    }
    private func run(_ work: @escaping @MainActor () async throws -> Void) {
        guard !busy, park.profile?.id == flow.owner else { return }
        busy = true
        feedback = ""
        Task {
            defer { busy = false }
            do { try await work() }
            catch {
                guard park.profile?.id == flow.owner else { return }
                let key = (error as? APIError)?.error.code
                if key == "INVALID_CODE" {
                    if flow.step == .details { flow.back() }
                    code = ""
                    focus = .code
                }
                switch key {
                case "WEAK_PASSWORD", "INVALID_CODE", "RATE_LIMITED": feedback = error.localizedDescription
                case "ADOPTION_LIMIT": feedback = hello("quota")
                case "PET_UNAVAILABLE", "AGREEMENT_ENDED": feedback = hello("unavailable")
                case "INVALID_INPUT": feedback = hello("invalid")
                default: feedback = hello("retry")
                }
            }
        }
    }
    private func sendCode() {
        guard flow.cooldown(at: Date()) == 0 else { return }
        guard validEmail else {
            feedback = hello("invalidEmail")
            return
        }
        run {
            let _: Empty = try await park.client.request(.sendCode, body: payload(["email": address, "purpose": "register"]), authenticated: false)
            code = ""
            flow.sentCode(at: Date())
            focus = .code
        }
    }
    private func register() {
        guard canRegister, park.profile?.guest == true else { return }
        run {
            let owner = flow.owner
            guard await park.client.userID == owner else { throw CancellationError() }
            // This endpoint also permits a bare registration. Keep the guest Bearer to upgrade in place.
            let result: Tokens = try await park.client.request(.register, body: payload([
                "email": address, "code": code, "password": password, "nickname": name,
                "age": Int(age) ?? 0, "terms": terms,
            ]), authenticated: true)
            guard result.user_id == owner, park.profile?.id == owner,
                  await park.client.userID == owner else { throw CancellationError() }
            try await park.client.save(result)
            code = ""
            password = ""
            guard flow.registered(as: result.user_id) else { throw CancellationError() }
            archive = flow.encoded()
            try await refreshMember()
        }
    }
    private func refreshMember() async throws {
        try await park.account()
        guard park.profile?.id == flow.owner, park.profile?.guest == false else { throw CancellationError() }
        await park.refreshGrowth()
    }
    private func adopt(_ pet: Resident) {
        guard let owner = park.profile, owner.id == flow.owner, !owner.guest, pet.health != "departed" else { return }
        run {
            let value: Certificate = try await park.client.request(.adopt, id: pet.id,
                body: payload(["agreement": true]), key: flow.adoptionKey)
            guard park.profile?.id == owner.id, value.pet == flow.pet else { throw CancellationError() }
            park.certificates.removeAll { $0.pet == value.pet }
            park.certificates.append(value)
            await park.library.save(owner, park.receipts, park.certificates)
            await park.refreshGrowth()
            showCertificate = true
        }
    }
    private var top: some View {
        HStack(spacing: 14) {
            if flow.canGoBack {
                Button { goBack() } label: {
                    Image(systemName: "chevron.left").frame(minWidth: 44, minHeight: 44)
                }.accessibilityLabel(hello("back"))
            }
            ProgressView(value: Double(flow.step.rawValue), total: 7)
                .tint(.green).accessibilityLabel(hello("progress", flow.step.rawValue))
            Text("\(flow.step.rawValue)/7").font(.caption.monospacedDigit()).foregroundStyle(.secondary)
            Button(hello("skip")) {
                leave(completed: certificate != nil && flow.step == .adoption)
            }.frame(minHeight: 44)
        }.padding(.horizontal, 20).padding(.vertical, 4).disabled(busy)
    }
    private func bubble(_ text: String) -> some View {
        HStack(alignment: .center, spacing: 12) {
            WelcomeTurtle(animated: false).frame(width: 70, height: 62).accessibilityHidden(true)
            Text(text).font(.title3.bold()).fixedSize(horizontal: false, vertical: true)
                .padding(16).background(.green.opacity(0.12), in: .rect(cornerRadius: 22))
        }.frame(maxWidth: .infinity, alignment: .leading)
    }
    private func primary(_ label: String, enabled: Bool = true, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(label).font(.headline).frame(maxWidth: .infinity, minHeight: 44)
        }.buttonStyle(.borderedProminent).controlSize(.large).disabled(!enabled || busy)
    }
    private var welcome: some View {
        VStack(spacing: 24) {
            WelcomeTurtle(animated: !reduceMotion).frame(maxWidth: 260).aspectRatio(1.25, contentMode: .fit)
                .accessibilityLabel(hello("turtle"))
            Text(hello("hi")).font(.largeTitle.bold())
            Text(hello("intro")).font(.title3).multilineTextAlignment(.center)
                .padding(20).background(.green.opacity(0.10), in: .rect(cornerRadius: 24))
            primary(hello("start")) { flow.start() }
            Button(hello("existing")) { leave(account: true) }.frame(minHeight: 44)
        }
    }
    private func speciesName(_ kind: String) -> String {
        let label = hello("species." + kind)
        return label == "species." + kind ? kind.capitalized : label
    }
    private var pick: some View {
        VStack(spacing: 18) {
            bubble(hello("who"))
            ForEach(choices, id: \.self) { kind in
                let chosen = species == kind
                let icon = ["fish":"fish.fill", "turtle":"tortoise.fill", "rabbit":"hare.fill", "dog":"dog.fill", "cat":"cat.fill", "bird":"bird.fill"][kind]
                Button { species = kind } label: {
                    HStack(spacing: 16) {
                        Image(systemName: icon ?? "pawprint.fill").font(.title2).frame(width: 42)
                        Text(speciesName(kind)).font(.headline)
                        Spacer()
                        Image(systemName: chosen ? "checkmark.circle.fill" : "circle")
                    }.foregroundStyle(chosen ? Color.green : Color.primary)
                    .padding(20).background(.green.opacity(chosen ? 0.14 : 0.04), in: .rect(cornerRadius: 20))
                    .overlay { RoundedRectangle(cornerRadius: 20).stroke(chosen ? Color.green : Color.secondary.opacity(0.25), lineWidth: 2) }
                }.buttonStyle(.plain).accessibilityAddTraits(chosen ? .isSelected : [])
            }
            if choices.isEmpty { unavailable }
            else {
                primary(hello("continue"), enabled: recommended != nil && !park.offline) {
                    if let recommended { flow.choose(recommended) }
                }
            }
        }
    }
    private var unavailable: some View {
        VStack(spacing: 14) {
            Text(hello("unavailable")).foregroundStyle(.secondary)
            Button(hello("refresh")) { run { await park.load() } }.disabled(park.offline)
        }
    }
    private var emailStep: some View {
        VStack(alignment: .leading, spacing: 16) {
            bubble(hello("save"))
            TextField(hello("email"), text: $email)
                .textContentType(.emailAddress).autocorrectionDisabled().focused($focus, equals: .email)
                #if os(iOS)
                .keyboardType(.emailAddress).textInputAutocapitalization(.never)
                #endif
                .textFieldStyle(.roundedBorder)
            TimelineView(.periodic(from: Date(), by: 1)) { context in
                let seconds = flow.cooldown(at: context.date)
                primary(seconds > 0 ? hello("resendWait", seconds) : hello("send"),
                        enabled: !address.isEmpty && seconds == 0 && !park.offline) { sendCode() }
            }
            if flow.retryAfter != nil {
                Button(hello("haveCode")) {
                    if validEmail { flow.resumeCode(); focus = .code }
                    else { feedback = hello("invalidEmail") }
                }.frame(minHeight: 44)
            }
            Button(hello("existing")) { leave(account: true) }.frame(minHeight: 44)
            Text(hello("accountHint")).font(.footnote).foregroundStyle(.secondary)
        }
    }

    private func verifyCode(_ value: String) {
        guard value.count == 6, !park.offline else { return }
        run {
            let _: Empty = try await park.client.request(.checkRegistrationCode,
                body: payload(["email": address, "code": value]))
            guard code == value, flow.owner == park.profile?.id else { return }
            flow.continueWithCode(value)
            focus = .nickname
        }
    }
    private var codeStep: some View {
        VStack(spacing: 18) {
            bubble(hello("enterCode", address))
            // A single native field supports pasting and OS autofill. The cells are visual only.
            TextField(hello("code"), text: Binding(get: { code }, set: { code = OnboardingState.digits($0) }))
                .textContentType(.oneTimeCode).textFieldStyle(.plain).focused($focus, equals: .code)
                #if os(iOS)
                .keyboardType(.numberPad)
                #endif
                .foregroundStyle(.clear).tint(.clear).frame(height: 60)
                .overlay {
                    HStack(spacing: 7) {
                        let digits = Array(code)
                        ForEach(0..<6, id: \.self) { i in
                            Text(digits.indices.contains(i) ? String(digits[i]) : " ")
                                .font(.title2.monospacedDigit().bold()).frame(maxWidth: .infinity, minHeight: 54)
                                .background(.green.opacity(0.06), in: .rect(cornerRadius: 12))
                                .overlay { RoundedRectangle(cornerRadius: 12)
                                    .stroke(code.count == i ? Color.green : Color.secondary.opacity(0.32), lineWidth: 2) }
                        }
                    }.allowsHitTesting(false).accessibilityHidden(true)
                }
                .onChange(of: code) { _, value in if value.count == 6 { verifyCode(value) } }
                .onAppear { focus = .code }
            if code.count == 6 && !busy {
                Button(hello("verify")) { verifyCode(code) }.disabled(park.offline)
            }
            TimelineView(.periodic(from: Date(), by: 1)) { context in
                let seconds = flow.cooldown(at: context.date)
                Button(seconds > 0 ? hello("resendWait", seconds) : hello("resend")) { sendCode() }
                    .frame(minHeight: 44).disabled(seconds > 0 || park.offline)
            }
            Text(hello("codeHint")).font(.footnote).foregroundStyle(.secondary)
        }
    }
    private var strength: Int {
        if password.utf16.count < 8 { return 1 }
        let classes = [CharacterSet.lowercaseLetters, .uppercaseLetters, .decimalDigits, .symbols, .punctuationCharacters]
        return password.count >= 12 && classes.filter { password.rangeOfCharacter(from: $0) != nil }.count >= 3 ? 3 : 2
    }
    private var profileStep: some View {
        VStack(alignment: .leading, spacing: 16) {
            bubble(hello("details"))
            TextField(hello("nickname"), text: $nickname).textContentType(.nickname).focused($focus, equals: .nickname)
            SecureField(hello("password"), text: $password).textContentType(.newPassword).focused($focus, equals: .password)
            if !password.isEmpty {
                HStack {
                    ProgressView(value: Double(strength), total: 3).tint(strength == 3 ? .green : .orange)
                    Text(hello("strength\(strength)")).font(.caption)
                }
            }
            TextField(hello("age"), text: $age)
                .focused($focus, equals: .age)
                #if os(iOS)
                .keyboardType(.numberPad)
                #endif
            Text(hello("ageHint")).font(.footnote).foregroundStyle(.secondary)
            Toggle(hello("terms"), isOn: $terms)
            primary(hello("register"), enabled: canRegister && !park.offline) { register() }
        }.textFieldStyle(.roundedBorder)
    }

    @ViewBuilder private var adoptionStep: some View {
        if park.profile?.guest != false {
            bubble(hello("checkingAccount"))
            Button(hello("refresh")) { run { try await refreshMember() } }.disabled(park.offline)
        } else if let pet = resident, pet.health != "departed" {
            if pet.aquatic != nil {
                AquaticObservation(owner:flow.owner,pet:pet,embedded:true)
                primary(hello("daily")) { leave(completed:true) }
            } else if certificate != nil {
                bubble(hello("welcomeFamily", pet.name))
                Button { showCertificate = true } label: { Label(hello("certificate"), systemImage: "seal.fill") }
                primary(hello("daily")) { leave(completed: true) }
            } else {
                bubble(hello("saved", pet.name))
                VStack(alignment: .leading, spacing: 18) {
                    Label { Text("pledgeHome", tableName: "Family") } icon: { Image(systemName: "house.fill") }
                    Label { Text("pledgeBond", tableName: "Family") } icon: { Image(systemName: "heart.fill") }
                    Label { Text("pledgeKind", tableName: "Family") } icon: { Image(systemName: "hand.thumbsup.fill") }
                    AdoptionQuotaLabel()
                }.frame(maxWidth: .infinity, alignment: .leading).padding(20)
                    .background(.green.opacity(0.08), in: .rect(cornerRadius: 20))
                primary(hello("adopt"), enabled: !park.offline) { adopt(pet) }
            }
        } else { unavailable }
    }

    @ViewBuilder private var page: some View {
        switch flow.step {
        case .welcome: welcome
        case .species: pick
        case .room:
            if let pet = resident, pet.aquatic?.active != false {
                FirstVisit(pet: pet, flow: $flow, finish: { leave(completed: true) })
            } else { unavailable }
        case .email: emailStep
        case .code: codeStep
        case .details: profileStep
        case .adoption: adoptionStep
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            top
            if park.offline { Label(hello("offline"), systemImage: "wifi.slash").font(.caption) }
            ScrollView {
                VStack(spacing: 20) {
                    page
                    if busy { ProgressView().accessibilityLabel(hello("working")) }
                    if !feedback.isEmpty {
                        Text(feedback).font(.callout).foregroundStyle(.red)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }.padding(.horizontal, 22).padding(.vertical, 16)
                    .frame(maxWidth: 540).frame(maxWidth: .infinity)
                    .disabled(busy)
            }.id(flow.step).scrollDismissesKeyboard(.interactively)
        }
        .animation(reduceMotion ? nil : .smooth(duration: 0.3), value: flow.step)
        .onAppear { archive = flow.encoded() }
        .onChange(of: flow) { _, value in
            if park.profile?.id == value.owner, park.onboardingPresented { archive = value.encoded() }
        }
        .onChange(of: flow.step) { old, new in
            if !(old == .details && new == .code) { feedback = "" }
            if ![.email, .code, .details].contains(new) { focus = nil }
        }
        .sheet(isPresented: $showCertificate) {
            NavigationStack {
                if let certificate {
                    FamilyCertificate(certificate: certificate).toolbar { Button(hello("close")) { showCertificate = false } }
                }
            }
        }
    }
}

private struct WelcomeTurtle: View {
    let animated: Bool
    @State private var raised = false
    var body: some View {
        GeometryReader { box in
            CelebrationTurtle(lifted: raised)
                .scaleEffect(min(box.size.width / 174, box.size.height / 162))
                .position(x: box.size.width / 2, y: box.size.height / 2)
        }
        .task(id: animated) {
            guard animated, !ProcessInfo.processInfo.isLowPowerModeEnabled else { raised = false; return }
            for _ in 0..<2 {
                withAnimation(.bouncy(duration: 0.48)) { raised = true }
                do { try await Task.sleep(for: .milliseconds(500)) } catch { return }
                withAnimation(.smooth(duration: 0.35)) { raised = false }
                do { try await Task.sleep(for: .milliseconds(400)) } catch { return }
            }
        }
    }
}

private struct FirstVisit: View {
    let pet: Resident
    @Binding var flow: OnboardingState
    let finish: () -> Void
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    @State private var player: AVPlayer?
    @State private var poster: URL?
    @State private var patCount: Int?
    @State private var streamFailed = false
    @State private var reload = 0

    private var live: Bool {
        phase == .active && !park.offline && park.onboardingPresented &&
            park.profile?.id == flow.owner && flow.step == .room && !flow.paused
    }
    private var activeKey: String { "\(live)/\(pet.id)/\(pet.health)" }
    private func stop() {
        player?.pause()
        player?.replaceCurrentItem(with: nil)
        player = nil
    }
    private func watch() async {
        stop()
        guard live, pet.health == "active" else { return }
        streamFailed = false
        while !Task.isCancelled && live {
            do {
                let status: Playback = try await park.client.request(.playback, id: pet.habitat, authenticated: false)
                guard !Task.isCancelled && live else { return }
                poster = status.poster
                let preferred = "wide"
                guard status.online, let camera = status.cameras.first(where: { $0.camera == preferred }) ?? status.cameras.first
                    else { stop(); streamFailed = true; return }
                if player == nil || player?.currentItem?.status == .failed {
                    let next = AVPlayer(url: camera.url)
                    next.isMuted = true
                    player = next
                    next.play()
                }
                try await Task.sleep(for: .seconds(15))
            } catch {
                guard !Task.isCancelled else { return }
                stop()
                streamFailed = true
                return
            }
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(hello("meet", pet.name)).font(.largeTitle.bold())
            if let player {
                VideoPlayer(player: player).aspectRatio(16/9, contentMode: .fit).clipShape(.rect(cornerRadius: 18))
            } else if let poster {
                AsyncImage(url: poster) { image in image.resizable().scaledToFit() } placeholder: { Color.gray.opacity(0.12) }
                    .aspectRatio(16/9, contentMode: .fit).clipShape(.rect(cornerRadius: 18))
            } else if !streamFailed && live && pet.health == "active" {
                ProgressView().frame(maxWidth: .infinity, minHeight: 130)
            }
            Text("demoHabitat").font(.caption).foregroundStyle(.secondary)
            if streamFailed || pet.health != "active" {
                Text(hello("streamIssue"))
                Button(hello("refresh")) { reload += 1; Task { await park.load() } }.disabled(!live)
            } else if player != nil {
                RoomGrowth(pet: pet, player: player, covered: false, count: $patCount)
            }
            if pet.health != "departed", pet.aquatic?.active != false {
                if pet.aquatic != nil { AquaticObservation(owner:flow.owner,pet:pet,revision:reload,embedded:true) }
                PlannedMeals(pet: pet, owner: flow.owner, revision: reload, embedded: true)
                    .id(flow.owner + "/" + pet.id)
                Button(hello("follow")) { flow.registerToFollow() }
                    .buttonStyle(.borderedProminent).disabled(!live)
            }
            Button(hello("home"), action: finish)
        }
        .task(id: activeKey + "/\(reload)") { await watch() }
        .onDisappear { stop() }
    }
}
