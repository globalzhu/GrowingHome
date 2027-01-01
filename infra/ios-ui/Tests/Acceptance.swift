import XCTest
import Vision

@MainActor final class Acceptance: XCTestCase {
    private var app: XCUIApplication!

    override func setUpWithError() throws {
        continueAfterFailure = false
        let id = try XCTUnwrap(Bundle(for: Self.self).object(forInfoDictionaryKey: "AppUnderTest") as? String)
        if name.contains("testFeederControls") || name.contains("testKeeperDiary") {
            #if targetEnvironment(simulator)
            let env = ProcessInfo.processInfo.environment
            guard id == "org.growinghome.ios", env["GH_TRIAL_FIXTURE"] != nil,
                  let port = UInt16(env["GH_TRIAL_LOCAL_PORT"] ?? ""), port >= 1024 else {
                throw XCTSkip("Requires an isolated Debug camera fixture")
            }
            #else
            throw XCTSkip("Only supported on an isolated simulator")
            #endif
        }
        app = XCUIApplication(bundleIdentifier: id)
        app.launchArguments += ["-AppleLanguages", "(zh-Hans)", "-AppleLocale", "zh_CN"]
        if let fixture = ProcessInfo.processInfo.environment["GH_TRIAL_FIXTURE"] {
            _ = try XCTUnwrap(UUID(uuidString: fixture), "Invalid fixture ID")
            app.launchEnvironment["GH_TRIAL_FIXTURE"] = fixture
            #if targetEnvironment(simulator)
            app.launchEnvironment["GH_TRIAL_LOCAL_PORT"] = ProcessInfo.processInfo.environment["GH_TRIAL_LOCAL_PORT"]
            if id == "org.growinghome.ios", name.contains("testUnitCameraPlayback"),
               app.launchEnvironment["GH_TRIAL_LOCAL_PORT"] != nil {
                // Stress the live overlays without changing the user's simulator preferences.
                app.launchArguments += ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryXXXL",
                                        "-UIAccessibilityBoldTextEnabled", "YES"]
            }
            #endif
        }
        app.launch()
    }

    private func capture(_ title: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = title
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    // Public, read-only baseline. Never submit a registration, interaction or equipment command.
    func testFeedAndAccountSheet() throws {
        let discover = app.buttons["遇见"].firstMatch
        XCTAssertTrue(discover.waitForExistence(timeout: 15))
        capture("01-home")
        let account = guestEntry
        if !account.waitForExistence(timeout: 2) {
            let profile = app.buttons["nav.profile"]
            XCTAssertTrue(profile.waitForExistence(timeout: 4))
            profile.tap()
            XCTAssertTrue(app.buttons["设置"].waitForExistence(timeout: 5))
            capture("02-existing-session")
            return
        }
        account.tap()
        let signup = app.buttons["注册"].firstMatch
        XCTAssertTrue(signup.waitForExistence(timeout: 6))
        signup.tap()
        XCTAssertGreaterThan(app.secureTextFields.count, 0)
        capture("02-registration")
        // Dismiss in the upper part of the sheet, outside the scrollable form.
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.08)).tap()
    }

    func testLaunchResponsiveness() {
        let options = XCTMeasureOptions()
        options.iterationCount = 3
        app.terminate()
        measure(metrics: [XCTApplicationLaunchMetric(waitUntilResponsive: true)], options: options) {
            app.launch()
        }
    }
    func testVideoReadyLatency() {
        app.terminate()
        let options = XCTMeasureOptions()
        options.iterationCount = 3
        measure(metrics: [XCTOSSignpostMetric(subsystem: "org.growinghome.trial", category: "PointsOfInterest", name: "VideoFirstFrame")], options: options) {
            app.launch()
            XCTAssertTrue(app.buttons["pet.profile.razor"].waitForExistence(timeout: 12))
            // Remain on the same video until rendered; a navigation cancellation is not a valid sample.
            Thread.sleep(forTimeInterval: 3)
        }
    }

    func testSwipeMemoryAndHitches() {
        let visiblePet = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "pet.adoption.")).firstMatch
        XCTAssertTrue(visiblePet.waitForExistence(timeout: 12))
        let options = XCTMeasureOptions()
        options.iterationCount = 3
        measure(metrics: [XCTMemoryMetric(application: app), XCTOSSignpostMetric.scrollingAndDecelerationMetric], options: options) {
            let scroll = app.collectionViews["pet.feed.pager"]
            scroll.swipeUp()
            scroll.swipeDown()
        }
    }

    func testRecoverAfterNetworkTimeout() throws {
        _ = try XCTUnwrap(ProcessInfo.processInfo.environment["GH_TRIAL_FIXTURE"])
        app.terminate()
        app.launchEnvironment["GH_TRIAL_DELAY"] = "timeout"
        app.launch()
        let retry = app.buttons["重试"].firstMatch
        XCTAssertTrue(retry.waitForExistence(timeout: 20))
        capture("07-network-timeout")
        app.terminate()
        app.launchEnvironment.removeValue(forKey:"GH_TRIAL_DELAY")
        app.launch()
        XCTAssertTrue(app.staticTexts["验收夹具-" + (ProcessInfo.processInfo.environment["GH_TRIAL_FIXTURE"] ?? "").lowercased().prefix(8)].waitForExistence(timeout: 12))
    }

    private func qr(_ label: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label == %@",label)).allElementsBoundByIndex.first(where: { $0.isHittable }) ?? app.buttons[label].firstMatch
    }
    private func press(_ label: String, file: StaticString = #filePath, line: UInt = #line) {
        if label == "退出登录", !app.buttons["退出登录"].exists { qr("设置").tap() }
        let button = qr(label)
        XCTAssertTrue(button.waitForExistence(timeout: 7), "Missing button: \(label)", file: file, line: line)
        button.tap()
    }
    // Exercise the same visible badge position as a finger. XCTest can synthesize
    // {-1,-1} for a button inside the vertically paged SwiftUI scroll container.
    private func tapInViewport(_ target: XCUIElement, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(target.waitForExistence(timeout: 6), file: file, line: line)
        let screen = app.frame
        var last = CGRect.null
        for _ in 0..<12 {
            let rect = target.frame
            let point = CGPoint(x: rect.midX, y: rect.midY)
            if !rect.isEmpty && screen.contains(point) && !last.isNull &&
                abs(rect.midX-last.midX) < 1 && abs(rect.midY-last.midY) < 1 {
                app.coordinate(withNormalizedOffset: .zero)
                    .withOffset(CGVector(dx: point.x-screen.minX, dy: point.y-screen.minY)).tap()
                return
            }
            last = rect
            Thread.sleep(forTimeInterval: 0.15)
        }
        XCTFail("Control has no stable visible position", file: file, line: line)
    }
    private func tapBadge(_ label: String) {
        let candidate = app.buttons.matching(NSPredicate(format: "label == %@",label))
        let device = app.frame
        XCTAssertTrue(candidate.firstMatch.waitForExistence(timeout: 6))
        guard let target = candidate.allElementsBoundByIndex.first(where: {
            let r = $0.frame
            return !r.isEmpty && device.contains(CGPoint(x: r.midX, y: r.midY))
        }) else { XCTFail("Badge is outside the visible viewport"); return }
        // The status chip sits along the lower edge of the avatar. Use the
        // chip's actual text, as opposed to its containing portrait's center.
        let chip = target.staticTexts[label].firstMatch
        tapInViewport(chip.exists ? chip : target)
    }
    // Decline credential storage only within the disposable test journey.
    private func dismissPasswordSaveOffer() {
        guard ProcessInfo.processInfo.environment["GH_TRIAL_FIXTURE"] != nil else { return }
        // The password manager is sometimes composited over our app without
        // exposing its window through either accessibility hierarchy.
        let system = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let deadline = Date().addingTimeInterval(7)
        var samples = 0
        repeat {
            samples += 1
            for host in [app!, system] {
                let offer = host.sheets.matching(NSPredicate(format:
                    "label CONTAINS[c] %@ OR label CONTAINS[c] %@ OR label CONTAINS[c] %@",
                    "保存密码","存储密码","save")).firstMatch
                let later = offer.buttons.matching(NSPredicate(format: "label IN %@", ["以后","稍后","暂不","现在不要","Not Now"])).firstMatch
                if offer.exists && later.exists && later.isHittable { later.tap(); Thread.sleep(forTimeInterval: 0.6); return }
            }
            if let image = XCUIScreen.main.screenshot().image.cgImage {
                let request = VNRecognizeTextRequest()
                request.recognitionLanguages = ["zh-Hans","en-US"]
                request.usesLanguageCorrection = false
                try? VNImageRequestHandler(cgImage: image).perform([request])
                let words = (request.results ?? []).compactMap { item -> (String, CGRect)? in
                    guard let text = item.topCandidates(1).first?.string else { return nil }
                    return (text.replacingOccurrences(of: " ", with: "").lowercased(),item.boundingBox)
                }
                if words.contains(where: { $0.0.contains("保存密码") || $0.0.contains("存储密码") || $0.0.contains("储存密码") || ($0.0.contains("save") && $0.0.contains("password")) }),
                   let later = words.first(where: { ["以后","稍后","暂不","现在不要","notnow"].contains($0.0) }) {
                    let rect = later.1
                    app.coordinate(withNormalizedOffset: CGVector(dx: rect.midX,dy: 1-rect.midY)).tap()
                    Thread.sleep(forTimeInterval: 0.6)
                    return
                }
            }
            Thread.sleep(forTimeInterval: 0.25)
        } while (Date() < deadline || samples < 3) && samples < 10
    }
    private func enter(_ element: XCUIElement, _ text: String) {
        XCTAssertTrue(element.waitForExistence(timeout: 7))
        element.tap()
        if element.elementType == .secureTextField && ProcessInfo.processInfo.environment["GH_TRIAL_FIXTURE"] != nil {
            for host in [app!, XCUIApplication(bundleIdentifier: "com.apple.springboard")] {
                let strong = host.buttons.matching(NSPredicate(format: "label IN %@", ["填充强密码","Use Strong Password","Fill Strong Password"])).firstMatch
                if strong.exists && strong.isHittable {
                    let options = host.buttons.matching(NSPredicate(format: "label IN %@", ["其他选项","其他选项…","其他选项⋯","Other Options","Other Options…"])).firstMatch
                    if options.exists && options.isHittable { options.tap() }
                    let own = host.buttons.matching(NSPredicate(format: "label IN %@", ["选取我自己的密码","选取自己的密码","使用我自己的密码","自行设置密码","Choose My Own Password"])).firstMatch
                    if own.exists && own.isHittable { own.tap() }
                }
            }
        }
        element.typeText(text)
        let done = app.toolbars.buttons["完成"].firstMatch
        if done.exists && done.isHittable { done.tap() }
    }
    private func closeAccountSheet() {
        let close = app.buttons["关闭"].firstMatch
        if close.exists { close.tap() }
    }
    private func nav(_ label: String) { press(label) }

    // Run explicitly with a member who follows a pet with several published works.
    func testFollowedPetPortraitReadOnly() throws {
        continueAfterFailure = false
        let mine = app.buttons["feed.mine"]
        XCTAssertTrue(mine.waitForExistence(timeout: 10))
        mine.tap()
        try XCTSkipIf(app.buttons["account.submit"].exists, "Requires a signed-in member")
        let portraits = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'pet.avatar.'"))
        func visible() -> XCUIElement? {
            portraits.allElementsBoundByIndex.first { $0.isHittable }
        }
        let pager = app.collectionViews["pet.feed.pager"]
        let first = try XCTUnwrap(visible())
        let identity = try XCTUnwrap(first.value as? String)
        XCTAssertFalse(identity.isEmpty)
        let start = first.identifier
        pager.swipeUp()
        let second = try XCTUnwrap(visible())
        try XCTSkipIf(second.identifier == start, "Selected pet needs multiple works")
        XCTAssertEqual(second.value as? String, identity)
        pager.swipeDown()
        let returned = try XCTUnwrap(visible())
        XCTAssertEqual(returned.identifier, start)
        XCTAssertEqual(returned.value as? String, identity)
    }

    func testPublishedQualityMenuReadOnly() throws {
        let pager = app.collectionViews["pet.feed.pager"]
        XCTAssertTrue(pager.waitForExistence(timeout: 15))
        let status = app.staticTexts["media.status.guppy"]
        for _ in 0..<8 {
            if status.exists { break }
            pager.swipeUp()
        }
        let ready = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value BEGINSWITH %@", "画面就绪"), object: status)
        XCTAssertEqual(XCTWaiter.wait(for: [ready], timeout: 20), .completed)
        capture("published-aquarium-master")
        point(0.5, 0.42).press(forDuration: 0.8)
        let picker = app.segmentedControls["feed.quality"]
        XCTAssertTrue(picker.waitForExistence(timeout: 5))
        for label in ["自动", "高清", "省流"] { XCTAssertTrue(picker.buttons[label].exists) }
        capture("published-quality-menu")
        app.buttons["关闭"].firstMatch.tap()
    }

    func testPublishedMontageAlbumAudioReadOnly() throws {
        let pager = app.collectionViews["pet.feed.pager"]
        let video = app.staticTexts["media.status.razor"]
        XCTAssertTrue(video.waitForExistence(timeout: 20))
        Thread.sleep(forTimeInterval: 7)
        pager.swipeUp()
        let image = app.images["album.image.painted-1.0"]
        let caption = app.staticTexts["album.caption.painted-1"]
        XCTAssertTrue(image.waitForExistence(timeout: 15))
        XCTAssertTrue(caption.exists)
        XCTAssertLessThanOrEqual(image.frame.maxY, caption.frame.minY + 1)
        capture("album-photo-and-caption")
        Thread.sleep(forTimeInterval: 3)
        point(0.78, 0.40).press(forDuration: 0.08, thenDragTo: point(0.20, 0.40))
        XCTAssertTrue(app.images["album.image.painted-1.1"].waitForExistence(timeout: 10))
        app.buttons["展开文案"].firstMatch.tap()
        XCTAssertTrue(app.buttons["收起文案"].firstMatch.exists)
        app.buttons["收起文案"].firstMatch.tap()
        Thread.sleep(forTimeInterval: 2)
        pager.swipeDown()
        XCTAssertTrue(video.waitForExistence(timeout: 10))
        Thread.sleep(forTimeInterval: 7)
        capture("returned-to-montage")
    }

    func testPublishedAlbumsReadOnly() async throws {
        try XCTSkipUnless(guestEntry.waitForExistence(timeout: 10), "Requires a guest session")
        struct Feed: Decodable {
            struct Card: Decodable {
                struct Page: Decodable { let text, image: String }
                let id: String
                let format: String
                let pages: [Page]
            }
            let groups: [Card]
        }
        var origin = "https://petgrowing.com"
        let env = ProcessInfo.processInfo.environment
        if let fixture = env["GH_TRIAL_FIXTURE"] {
            #if targetEnvironment(simulator)
            let port = try XCTUnwrap(UInt16(env["GH_TRIAL_LOCAL_PORT"] ?? ""))
            _ = try XCTUnwrap(UUID(uuidString: fixture))
            origin = "http://127.0.0.1:\(port)/trial-check/\(fixture.lowercased())"
            #else
            throw XCTSkip("Physical album acceptance uses the published guest feed")
            #endif
        }
        let url = try XCTUnwrap(URL(string: origin + "/app/v1/feed?limit=24"))
        let (data, response) = try await URLSession.shared.data(from: url)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        let cards = try JSONDecoder().decode(Feed.self, from: data).groups
        let albums = cards.filter { $0.format == "album" && $0.pages.count > 1 }.prefix(2)
        XCTAssertEqual(albums.count, 2, "Expected two published multi-page albums")
        let ids = Set(albums.map(\.id))
        var opened = 0
        let pager = app.collectionViews["pet.feed.pager"]
        for (index, card) in cards.enumerated() {
            if index > 0 { pager.swipeUp() }
            if ids.contains(card.id) {
                for (n, page) in card.pages.enumerated() {
                    if n > 0 { point(0.77, 0.42).press(forDuration: 0.1, thenDragTo: point(0.22, 0.42)) }
                    XCTAssertTrue(app.staticTexts["\(n + 1) / \(card.pages.count) · 图文"].waitForExistence(timeout: 6))
                    XCTAssertTrue(app.staticTexts[page.text].firstMatch.isHittable)
                    if page.image.hasPrefix("asset-") {
                        XCTAssertTrue(app.images["album.image.\(card.id).\(n)"].waitForExistence(timeout: 6))
                    }
                    capture("published-\(card.id)-\(n + 1)")
                }
                opened += 1
                if opened == albums.count { break }
            }
        }
        XCTAssertEqual(opened, albums.count)
    }

    func testTabsAndFormats() {
        XCTAssertTrue(app.buttons["遇见"].waitForExistence(timeout: 8))
        let guest = guestEntry.waitForExistence(timeout: 3)
        for label in ["朋友","消息","我","首页"] {
            nav(label)
            if guest && label != "首页" { closeAccountSheet() }
        }
        let feed = app.collectionViews["pet.feed.pager"]
        XCTAssertTrue(app.buttons["pet.profile.razor"].waitForExistence(timeout: 12))
        capture("03-video")
        feed.swipeUp()
        XCTAssertTrue(app.staticTexts["1 / 2 · 图文"].waitForExistence(timeout: 6))
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.78,dy: 0.42))
            .press(forDuration: 0.08, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.16,dy: 0.42)))
        XCTAssertTrue(app.staticTexts["2 / 2 · 图文"].waitForExistence(timeout: 6))
        capture("04-album-page-2")
        feed.swipeUp()
        press("进入直播间")
        if guest {
            XCTAssertTrue(app.buttons["account.submit"].waitForExistence(timeout: 5))
            closeAccountSheet()
            return
        }
        XCTAssertTrue(app.staticTexts["尚未开播"].waitForExistence(timeout: 5))
        capture("05-live-offline")
        press("返回")
    }

    private var guestEntry: XCUIElement {
        app.buttons.matching(NSPredicate(format: "identifier == %@ AND value == %@", "feed.mine", "登录后查看")).firstMatch
    }
    private var memberEntry: XCUIElement {
        app.buttons.matching(NSPredicate(format: "identifier == %@ AND value == %@", "feed.mine", "已登录")).firstMatch
    }
    private func fixtureHome() throws {
        let fixture = try XCTUnwrap(ProcessInfo.processInfo.environment["GH_TRIAL_FIXTURE"])
        _ = try XCTUnwrap(UUID(uuidString: fixture))
        let marker = "验收夹具-" + fixture.lowercased().prefix(8)
        XCTAssertTrue(app.staticTexts[marker].waitForExistence(timeout: 15), "Missing isolated PC fixture marker")
        if memberEntry.exists {
            nav("我"); press("退出登录")
        }
        XCTAssertTrue(guestEntry.waitForExistence(timeout: 8))
    }
    private func fixtureLogin(_ role: String, fromSheet: Bool = false) throws {
        let env = ProcessInfo.processInfo.environment
        let email = try XCTUnwrap(env["GH_TRIAL_" + role + "_EMAIL"])
        XCTAssertTrue(email.hasSuffix("@example.invalid"))
        if !fromSheet {
            tapInViewport(guestEntry)
            // On a cold simulator a first tap can leave the guest feed unchanged.
            // Retry only the entry tap, never the actual sign-in request.
            if !app.textFields["account.identifier"].waitForExistence(timeout: 4),
               guestEntry.exists && guestEntry.isHittable {
                tapInViewport(guestEntry)
            }
        }
        enter(app.textFields["account.identifier"],email)
        enter(app.secureTextFields["account.password"],try XCTUnwrap(env["GH_TRIAL_" + role + "_PASSWORD"]))
        app.buttons["account.submit"].tap()
        XCTAssertTrue(memberEntry.waitForExistence(timeout: 10))
        dismissPasswordSaveOffer()
    }
    private func point(_ x: CGFloat, _ y: CGFloat) -> XCUICoordinate {
        app.coordinate(withNormalizedOffset: CGVector(dx: x, dy: y))
    }

    func testPetWorkProfile() throws {
        try fixtureHome()
        let name = app.buttons["pet.profile.razor"]
        tapInViewport(name)
        XCTAssertTrue(app.buttons["account.submit"].waitForExistence(timeout: 6))
        try fixtureLogin("NEUTRAL", fromSheet: true)
        tapInViewport(name)
        let follow = app.buttons["profile.follow"]
        XCTAssertTrue(follow.waitForExistence(timeout: 6))
        let wasFollowing = follow.label
        follow.tap()
        let changed = NSPredicate { _, _ in follow.exists && follow.label != wasFollowing && follow.isEnabled }
        XCTAssertEqual(XCTWaiter.wait(for: [expectation(for: changed, evaluatedWith: nil)], timeout: 8), .completed)
        follow.tap()
        capture("pet-profile")
        let filter = app.buttons["profile.filter"]
        let resting = filter.frame.midY
        point(0.52, 0.59).press(forDuration: 0.06, thenDragTo: point(0.52, 0.22))
        XCTAssertLessThan(filter.frame.midY, resting - 50, "Even a short gallery must scroll past the cover")
        XCTAssertTrue(app.buttons["profile.back"].isHittable)
        capture("pet-profile-scrolled")
        point(0.52, 0.29).press(forDuration: 0.06, thenDragTo: point(0.52, 0.86))
        XCTAssertTrue(follow.isHittable)
        app.buttons["profile.filter"].tap()
        press("图文")
        XCTAssertFalse(app.buttons["profile.work.razor"].exists)
        app.buttons["profile.filter"].tap()
        press("全部")
        if ProcessInfo.processInfo.environment["GH_TRIAL_SCALE_NEXT"] != nil {
            app.buttons["profile.search"].tap()
            let field = app.textFields["profile.query"]
            enter(field, "005995")
            field.typeText("\n")
            let id = "00000000-0000-4000-8000-000000005995"
            let deepWork = app.buttons["profile.work." + id]
            XCTAssertTrue(deepWork.waitForExistence(timeout: 8))
            tapInViewport(deepWork)
            XCTAssertTrue(app.buttons["keeper.open." + id].waitForExistence(timeout: 6))
            app.buttons["profile.works.back"].tap()
            XCTAssertTrue(deepWork.waitForExistence(timeout: 6))
            app.buttons["profile.search"].tap()
        }
        app.buttons["profile.adoption"].tap()
        XCTAssertTrue(app.buttons["adoption.owner"].waitForExistence(timeout: 8))
        press("关闭")
        app.buttons["profile.search"].tap()
        let query = app.textFields["profile.query"]
        enter(query, "NoSuchPetWork")
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "没有匹配")).firstMatch.waitForExistence(timeout: 6))
        app.buttons["profile.search"].tap()
        let work = app.buttons["profile.work.razor"]
        XCTAssertTrue(work.waitForExistence(timeout: 6))
        point(0.78, 0.35).press(forDuration: 0.06, thenDragTo: point(0.18, 0.35))
        XCTAssertTrue(app.buttons["profile.works.back"].waitForExistence(timeout: 6))
        point(0.2, 0.44).press(forDuration: 0.06, thenDragTo: point(0.82, 0.44))
        XCTAssertTrue(work.waitForExistence(timeout: 6))
        tapInViewport(work)
        XCTAssertTrue(app.buttons["profile.works.back"].waitForExistence(timeout: 6))
        app.buttons["profile.works.back"].tap()
        XCTAssertTrue(work.waitForExistence(timeout: 6))
        tapInViewport(app.buttons["profile.back"])
        XCTAssertTrue(name.waitForExistence(timeout: 6))
        XCTAssertFalse(app.buttons["profile.follow"].exists)
        tapInViewport(app.buttons["pet.avatar.razor"])
        XCTAssertTrue(app.buttons["profile.follow"].waitForExistence(timeout: 6))
        point(0.2, 0.35).press(forDuration: 0.06, thenDragTo: point(0.82, 0.35))
        XCTAssertTrue(name.waitForExistence(timeout: 6))
        XCTAssertTrue(follow.waitForNonExistence(timeout: 4))
    }

    func testRelatedFeedReturn() throws {
        try fixtureHome()
        let back = app.buttons["feed.related.back"]
        let pager = app.collectionViews["pet.feed.pager"]
        point(0.46, 0.43).tap()
        XCTAssertTrue(back.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["nav.profile"].exists)
        XCTAssertTrue(app.buttons["keeper.open.razor"].exists)
        pager.swipeUp()
        XCTAssertTrue(app.buttons["keeper.open.painted-3"].waitForExistence(timeout: 5))
        capture("related-video")
        point(0.20, 0.40).press(forDuration: 0.05, thenDragTo: point(0.82, 0.40))
        XCTAssertTrue(app.buttons["keeper.open.razor"].waitForExistence(timeout: 5))
        pager.swipeUp()
        XCTAssertTrue(app.staticTexts["1 / 2 · 图文"].waitForExistence(timeout: 5))
        point(0.8, 0.4).press(forDuration: 0.1, thenDragTo: point(0.15, 0.4))
        XCTAssertTrue(app.staticTexts["2 / 2 · 图文"].waitForExistence(timeout: 5))
        point(0.15, 0.4).press(forDuration: 0.1, thenDragTo: point(0.8, 0.4))
        XCTAssertTrue(app.staticTexts["1 / 2 · 图文"].waitForExistence(timeout: 5))
        point(0.8, 0.4).press(forDuration: 0.1, thenDragTo: point(0.15, 0.4))
        XCTAssertTrue(app.staticTexts["2 / 2 · 图文"].waitForExistence(timeout: 5))
        point(0.46, 0.43).tap()
        XCTAssertTrue(back.waitForExistence(timeout: 5))
        pager.swipeUp()
        XCTAssertTrue(app.buttons["keeper.open.guppy"].waitForExistence(timeout: 5))
        back.tap()
        XCTAssertTrue(app.staticTexts["2 / 2 · 图文"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["nav.profile"].exists)
        capture("outer-album-return")
    }

    func testDiscoverPlaybackGestures() throws {
        let entry = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "keeper.open.")).firstMatch
        XCTAssertTrue(entry.waitForExistence(timeout: 18))
        let original = entry.identifier
        let center = point(0.46, 0.42)
        center.press(forDuration: 0.65)
        let speed = app.buttons["feed.speed.1.5"]
        XCTAssertTrue(speed.waitForExistence(timeout: 5))
        speed.tap()
        center.press(forDuration: 0.65)
        press("清屏播放")
        XCTAssertTrue(app.buttons["退出清屏"].waitForExistence(timeout: 4))
        XCTAssertFalse(app.buttons["feed.search"].exists)
        press("退出清屏")
        point(0.12, 0.40).press(forDuration: 0.65, thenDragTo: point(0.12, 0.57), withVelocity: .slow, thenHoldForDuration: 0.15)
        XCTAssertTrue(app.buttons["退出 2 倍速"].waitForExistence(timeout: 5))
        press("退出 2 倍速")
        XCTAssertEqual(entry.identifier, original)
        point(0.22, 0.43).press(forDuration: 0.05, thenDragTo: point(0.82, 0.45))
        if app.buttons["account.submit"].waitForExistence(timeout: 3) { closeAccountSheet() }
        else { press("返回") }
        XCTAssertTrue(entry.waitForExistence(timeout: 4))
        XCTAssertEqual(entry.identifier, original)
        point(0.46, 0.68).press(forDuration: 0.05, thenDragTo: point(0.51, 0.25))
        let changed = NSPredicate { _, _ in entry.exists && entry.identifier != original }
        XCTAssertEqual(XCTWaiter.wait(for: [expectation(for: changed, evaluatedWith: nil)], timeout: 5), .completed)
    }
    func testPinchToFocusAndReturn() throws {
        let pager = app.collectionViews["pet.feed.pager"]
        let entry = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "keeper.open.")).firstMatch
        XCTAssertTrue(entry.waitForExistence(timeout: 18))
        let original = entry.identifier
        pager.pinch(withScale: 1.65, velocity: 1)
        XCTAssertTrue(app.buttons["退出清屏"].waitForExistence(timeout: 5))
        pager.pinch(withScale: 0.65, velocity: -1)
        XCTAssertTrue(entry.waitForExistence(timeout: 5))
        XCTAssertEqual(entry.identifier, original)
    }

    func testFeedSoundTracks() async throws {
        struct Sound: Decodable { let id: String; let audible: Bool }
        let env = ProcessInfo.processInfo.environment
        guard let port = env["GH_TRIAL_LOCAL_PORT"], let fixture = env["GH_TRIAL_FIXTURE"],
              let url = URL(string: "http://127.0.0.1:" + port + "/trial-check/" + fixture + "/weak/sound"),
              let (data, response) = try? await URLSession.shared.data(from: url),
              (response as? HTTPURLResponse)?.statusCode == 200 else { throw XCTSkip("Requires audited films") }
        let sounds = try JSONDecoder().decode([Sound].self, from: data)
        XCTAssertTrue(sounds.contains(where: \.audible) && sounds.contains { !$0.audible })
        for (index, sound) in sounds.enumerated() {
            if index > 0 { app.collectionViews["pet.feed.pager"].swipeUp() }
            let badge = app.staticTexts["media.status." + sound.id]
            let label = sound.audible ? "原声" : "原片无声"
            let shown = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label == %@ AND value BEGINSWITH %@", label, "画面就绪"), object: badge)
            await fulfillment(of: [shown], timeout: 15)
        }
    }

    func testVideoQualitySelection() throws {
        guard ProcessInfo.processInfo.environment["GH_TRIAL_LOCAL_PORT"] != nil else { throw XCTSkip("Requires rendition fixture") }
        let badge = app.staticTexts["media.status.clip-a"]
        XCTAssertTrue(badge.waitForExistence(timeout: 15))
        func select(_ title: String) {
            point(0.5, 0.42).press(forDuration: 0.8)
            let picker = app.segmentedControls["feed.quality"]
            XCTAssertTrue(picker.waitForExistence(timeout: 5))
            picker.buttons[title].tap()
            app.buttons["关闭"].firstMatch.tap()
            XCTAssertTrue(badge.waitForExistence(timeout: 8))
            Thread.sleep(forTimeInterval: 2)
        }
        select("省流")
        select("高清")
        select("自动")
    }

    func testAlbumSoundNavigation() throws {
        guard ProcessInfo.processInfo.environment["GH_TRIAL_LOCAL_PORT"] != nil else { throw XCTSkip("Requires the album fixture") }
        let pager = app.collectionViews["pet.feed.pager"]
        XCTAssertTrue(app.staticTexts["media.status.clip-a"].waitForExistence(timeout:15))
        pager.swipeUp()
        let badge = app.staticTexts["media.status.album-b"]
        XCTAssertTrue(badge.waitForExistence(timeout:10))
        XCTAssertEqual(badge.label,"自定义音轨")
        XCTAssertTrue(app.images["album.image.album-b.0"].waitForExistence(timeout:12))
        let caption = app.staticTexts["album.caption.album-b"]
        XCTAssertTrue(caption.exists)
        XCTAssertLessThanOrEqual(app.images["album.image.album-b.0"].frame.maxY, caption.frame.minY + 1)
        point(0.75,0.40).press(forDuration:0.06,thenDragTo:point(0.2,0.4))
        XCTAssertTrue(app.images["album.image.album-b.1"].waitForExistence(timeout:12))
        pager.swipeUp()
        XCTAssertTrue(app.staticTexts["media.status.clip-c"].waitForExistence(timeout:10))
        pager.swipeUp()
        let other = app.staticTexts["media.status.album-d"]
        XCTAssertTrue(other.waitForExistence(timeout:10))
        XCTAssertEqual(other.label,"内置配乐")
        XCTAssertTrue(app.images["album.image.album-d.0"].waitForExistence(timeout:12))
        pager.swipeDown()
        pager.swipeDown()
        XCTAssertTrue(app.images["album.image.album-b.1"].waitForExistence(timeout:12))
    }

    func testWeakMixedFeedRevisit() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let port = env["GH_TRIAL_LOCAL_PORT"], let fixture = env["GH_TRIAL_FIXTURE"] else {
            throw XCTSkip("Requires the isolated weak feed")
        }
        let root = "http://127.0.0.1:" + port + "/trial-check/" + fixture + "/weak/"
        let ready = try XCTUnwrap(URL(string: root + "ready"))
        guard let (_, check) = try? await URLSession.shared.data(from: ready),
              (check as? HTTPURLResponse)?.statusCode == 200 else { throw XCTSkip("Requires weak feed origin") }
        let pager = app.collectionViews["pet.feed.pager"]
        func movie(_ id: String) {
            let element = app.staticTexts["media.status." + id]
            let shown = XCTNSPredicateExpectation(predicate: NSPredicate(format:"value BEGINSWITH %@", "画面就绪"), object: element)
            XCTAssertEqual(XCTWaiter.wait(for:[shown],timeout:15), .completed)
        }
        func photo(_ id: String, _ page: Int) {
            XCTAssertTrue(app.images["album.image." + id + "." + String(page)].waitForExistence(timeout:12))
        }
        movie("clip-a")
        pager.swipeUp(); photo("album-b", 0)
        point(0.75,0.40).press(forDuration:0.06,thenDragTo:point(0.2,0.4)); photo("album-b", 1)
        pager.swipeUp(); movie("clip-c")
        pager.swipeUp(); photo("album-d", 0)
        // Wait for verified full downloads. Partly received files are cold misses.
        // Re-enter the films once to complete any transfer cancelled by fast swiping.
        pager.swipeDown(); movie("clip-c")
        func completed() async throws -> Int {
            try JSONDecoder().decode([String].self, from: await URLSession.shared.data(from: ready).0).count
        }
        for _ in 0..<100 {
            if try await completed() == 5 { break }
            try await Task.sleep(for: .milliseconds(100))
        }
        if try await completed() < 5 {
            // A full HD clip can take almost a minute at 128 KiB/s. Finish watching
            // the first clip before classifying its next visit as a cache hit.
            pager.swipeDown(); photo("album-b", 1)
            pager.swipeDown(); movie("clip-a")
            for _ in 0..<150 {
                if try await completed() == 5 { break }
                try await Task.sleep(for: .milliseconds(500))
            }
            pager.swipeUp(); photo("album-b", 1)
            pager.swipeUp(); movie("clip-c")
        }
        let completedBeforeBlocking = try await completed()
        XCTAssertEqual(completedBeforeBlocking, 5)
        var req = URLRequest(url: try XCTUnwrap(URL(string: root + "block")))
        req.httpMethod = "POST"
        let (_, response) = try await URLSession.shared.data(for: req)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 204)
        pager.swipeDown(); photo("album-b", 1)
        pager.swipeDown(); movie("clip-a")
        pager.swipeUp(); pager.swipeUp(); pager.swipeUp(); photo("album-d",0)
        pager.swipeDown(); movie("clip-c")
        pager.swipeDown(); photo("album-b",1)
        point(0.22,0.40).press(forDuration:0.06,thenDragTo:point(0.75,0.4)); photo("album-b",0)
        pager.swipeDown(); movie("clip-a")
    }

    private func checkLiveFrames(_ elements: [XCUIElement], file: StaticString = #filePath, line: UInt = #line) {
        let screen = app.frame.insetBy(dx: -1, dy: -1)
        let frames = elements.map { $0.frame }
        for (index, rect) in frames.enumerated() {
            XCTAssertTrue(!rect.isEmpty && screen.contains(rect), "Clipped live element \(index): \(rect)", file: file, line: line)
            for other in frames[..<index] {
                let overlap = rect.intersection(other)
                XCTAssertTrue(overlap.width <= 1 || overlap.height <= 1,
                              "Live elements overlap: \(rect) and \(other)", file: file, line: line)
            }
        }
    }

    private func checkLivePicture(_ stage: String, in viewport: CGRect? = nil,
                                  file: StaticString = #filePath, line: UInt = #line) {
        // Sample the tank on both sides of the spinner, inside even the full-tank
        // letterbox and clear of the header and chat. The fixture may barely move.
        let screenFrame = app.frame
        func visible(_ image: CGImage, at x: CGFloat) -> Bool {
            let region = (viewport ?? screenFrame).applying(
                CGAffineTransform(scaleX: CGFloat(image.width) / screenFrame.width,
                                  y: CGFloat(image.height) / screenFrame.height))
            let rect = CGRect(x: region.minX + x * region.width, y: region.minY + 0.44 * region.height,
                              width: 0.24 * region.width, height: 0.12 * region.height)
            guard let crop = image.cropping(to: rect.integral) else { return false }
            var gray = [UInt8](repeating: 0, count: 48 * 24)
            gray.withUnsafeMutableBytes { bytes in
                let ctx = CGContext(data: bytes.baseAddress, width: 48, height: 24, bitsPerComponent: 8,
                                    bytesPerRow: 48, space: CGColorSpaceCreateDeviceGray(),
                                    bitmapInfo: CGImageAlphaInfo.none.rawValue)
                ctx?.draw(crop, in: CGRect(x: 0, y: 0, width: 48, height: 24))
            }
            // Reject the near-black background gradient and isolated bright UI pixels.
            gray.sort()
            let bright = gray[gray.count * 9 / 10]
            return bright > 32 && bright - gray[gray.count / 10] > 10
        }
        let deadline = Date().addingTimeInterval(6)
        var consecutive = 0
        while true {
            let screen = XCUIScreen.main.screenshot()
            if let image = screen.image.cgImage, visible(image, at: 0.08), visible(image, at: 0.68) {
                consecutive += 1
                if consecutive == 2 { return }
            } else { consecutive = 0 }
            if Date() >= deadline {
                let evidence = XCTAttachment(screenshot: screen)
                evidence.name = "unit-camera-no-picture-" + stage
                evidence.lifetime = .keepAlways
                add(evidence)
                XCTFail("No visible camera image after " + stage, file: file, line: line)
                return
            }
            Thread.sleep(forTimeInterval: 0.4)
        }
    }

    private func checkLiveHeader(expanded: Bool) {
        let water = app.descendants(matching: .any)["live.water"].firstMatch
        XCTAssertTrue(water.waitForExistence(timeout: 10))
        XCTAssertEqual(water.label, "最新水温 25.0 °C")
        let sample = water.value as? String ?? ""
        XCTAssertTrue(sample == "刚刚采样" || (1...29).contains { sample == "\($0)秒前采样" },
                      "Water sample age is missing or stale: \(sample)")
        let live = app.staticTexts["live.status"].firstMatch
        XCTAssertTrue(live.waitForExistence(timeout: 6))
        XCTAssertEqual(live.label, "直播中")
        XCTAssertGreaterThan(live.frame.width, live.frame.height, "The live badge wrapped vertically")
        let rank = app.buttons["live.rank"]
        XCTAssertEqual(rank.label, "人气榜")
        XCTAssertEqual(rank.value as? String, expanded ? "已展开" : "已收起")
        var elements = [live, water, app.staticTexts["live.resolution"], rank, app.buttons["live.plaza"],
                        app.buttons["live.follow"], app.buttons["live.audience"], app.buttons["live.close"]]
        if expanded { elements.append(app.staticTexts["live.rank.card"]) }
        checkLiveFrames(elements)
    }

    private func checkRoomInteraction(_ signal: (String) throws -> Void) throws {
        func message(_ text: String) -> XCUIElement {
            app.buttons.matching(NSPredicate(
                format: "identifier == 'live.message' AND label CONTAINS %@", text)).firstMatch
        }
        func banner(_ id: String, _ text: String) {
            let shown = app.staticTexts.matching(NSPredicate(
                format: "identifier == %@ AND label CONTAINS %@ AND label CONTAINS %@", id, "泡泡", text)).firstMatch
            XCTAssertTrue(shown.waitForExistence(timeout: 15), "Missing peer banner: " + text)
        }
        let follow = app.buttons["live.follow"]
        func waitForFollow(_ value: String) {
            let ready = XCTNSPredicateExpectation(predicate: NSPredicate(
                format: "exists == true AND enabled == true AND value == %@", value), object: follow)
            XCTAssertEqual(XCTWaiter.wait(for: [ready], timeout: 15), .completed, "Expected " + value)
        }
        waitForFollow("关注")
        tapInViewport(follow)
        waitForFollow("已关注")
        tapInViewport(app.buttons["live.plaza"])
        let closePlaza = app.buttons["live.plaza.close"]
        XCTAssertTrue(closePlaza.waitForExistence(timeout: 8))
        try signal("following")
        tapInViewport(app.buttons["live.plaza.followed"])
        XCTAssertTrue(app.buttons["live.plaza.room.razor"].waitForExistence(timeout: 6))
        XCTAssertEqual(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'live.plaza.room.'")).count, 1)
        capture("unit-camera-plaza")
        tapInViewport(closePlaza)
        XCTAssertTrue(closePlaza.waitForNonExistence(timeout: 6))
        XCTAssertTrue(app.buttons["live.close"].waitForExistence(timeout: 6))
        XCTAssertTrue(app.staticTexts["live.status"].firstMatch.waitForExistence(timeout: 10))
        waitForFollow("已关注")
        tapInViewport(follow)
        waitForFollow("关注")
        try signal("unfollowed")

        // Each real peer action starts only after the previous transient UI
        // has been observed. Nothing depends on simulator boot/decoder speed.
        try signal("join")
        banner("live.activity", "进入了直播间")
        capture("unit-camera-peer-joined")
        try signal("follow")
        banner("live.activity", "关注了栗子、同缸伙伴")
        capture("unit-camera-peer-followed")
        try signal("gift")
        banner("live.gift.banner", "小鱼干")
        capture("unit-camera-peer-gift")
        try signal("chat")
        let welcome = message("好可爱呀")
        XCTAssertTrue(welcome.waitForExistence(timeout: 15))
        tapInViewport(app.buttons["live.audience"])
        let close = app.buttons["live.audience.close"]
        XCTAssertTrue(close.waitForExistence(timeout: 5))
        let hostAvatar = app.images["live.audience.avatar.me"]
        let peerAvatar = app.images.matching(NSPredicate(
            format: "identifier BEGINSWITH 'live.audience.avatar.' AND identifier != 'live.audience.avatar.me' AND value == '小狗'")).firstMatch
        XCTAssertTrue(hostAvatar.waitForExistence(timeout: 5))
        XCTAssertEqual(hostAvatar.value as? String, "猫咪")
        XCTAssertTrue(peerAvatar.waitForExistence(timeout: 5))
        capture("unit-camera-audience")
        tapInViewport(close)
        tapInViewport(welcome)
        let input = app.textFields["live.input"]
        XCTAssertTrue(input.waitForExistence(timeout: 5))
        input.typeText("一起看栗子")
        capture("unit-camera-reply")
        tapInViewport(app.buttons["live.send"])
        XCTAssertTrue(message("一起看栗子").waitForExistence(timeout: 8))
        tapInViewport(app.buttons["live.heart"])
        tapInViewport(app.buttons["live.gifts"])
        tapInViewport(app.buttons["live.gift.flower"])
        capture("unit-camera-gifts")
        tapInViewport(app.buttons["live.gift.send"])
        let again = app.buttons["live.gift.again"]
        XCTAssertTrue(again.waitForExistence(timeout: 6))
        XCTAssertTrue(again.wait(for: \.isEnabled, toEqual: true, timeout: 3))
        again.tap()
        XCTAssertTrue(message("小花").waitForExistence(timeout: 6))
        let combo = app.staticTexts.matching(NSPredicate(
            format: "identifier == 'live.gift.banner' AND label CONTAINS '小花' AND label CONTAINS '×2'")).firstMatch
        XCTAssertTrue(combo.waitForExistence(timeout: 6))
        capture("unit-camera-social")
        let rank = app.buttons["live.rank"]
        let leaders = app.staticTexts["live.rank.card"]
        XCTAssertTrue(rank.waitForExistence(timeout: 8))
        XCTAssertFalse(leaders.exists, "A gift or heart should not automatically cover the video with the leaderboard")
        checkLiveHeader(expanded: false)
        tapInViewport(rank)
        XCTAssertTrue(leaders.waitForExistence(timeout: 5))
        checkLiveHeader(expanded: true)
        capture("unit-camera-live-rank")
        tapInViewport(rank)
        XCTAssertTrue(leaders.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["live.status"].exists)
    }

    private func checkLandscapeSourceFraming(whileZoomed: (() -> Void)? = nil) {
        let canvas = app.buttons["live.canvas"]
        let fit = app.buttons["live.framing.fit"]
        let balanced = app.buttons["live.framing.balanced"]
        let fill = app.buttons["live.framing.fill"]
        XCTAssertTrue(balanced.waitForExistence(timeout: 5))
        checkLiveFrames([fit, balanced, fill])
        // A previous pass may have persisted the full-tank selection.
        if fit.isSelected || fill.isSelected { tapInViewport(balanced) }
        expectValue(canvas, "适中，水平位置 50%")
        capture("unit-camera-balanced")
        tapInViewport(fit)
        expectValue(canvas, "全缸，水平位置 50%")
        capture("unit-camera-full-tank")
        tapInViewport(fill)
        expectValue(canvas, "铺满，水平位置 50%")
        point(0.73, 0.45).press(forDuration: 0.10, thenDragTo: point(0.29, 0.45),
                                withVelocity: .slow, thenHoldForDuration: 0.12)
        let moved = NSPredicate(format: "value BEGINSWITH %@ AND value != %@", "铺满", "铺满，水平位置 50%")
        let shifted = XCTNSPredicateExpectation(predicate: moved, object: canvas)
        XCTAssertEqual(XCTWaiter.wait(for: [shifted], timeout: 6), .completed, "Drag did not move the crop")
        XCTAssertTrue(app.staticTexts["live.status"].exists)
        XCTAssertTrue(app.buttons["live.close"].exists)
        capture("unit-camera-panned")
        tapInViewport(balanced)
        expectValue(canvas, "适中，水平位置 50%")
        canvas.pinch(withScale: 1.45, velocity: 1.0)
        let zoomed = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "value BEGINSWITH %@", "缩放 "), object: canvas)
        XCTAssertEqual(XCTWaiter.wait(for: [zoomed], timeout: 6), .completed, "Pinch did not change the zoom")
        let scale = app.staticTexts["live.framing.zoom"]
        XCTAssertTrue(scale.waitForExistence(timeout: 4))
        // The gesture-only fixture has no peer sending gifts to populate the rank.
        let rank = app.buttons["live.rank"]
        checkLiveFrames([scale, fit, balanced, fill] + (whileZoomed == nil || rank.exists ? [rank] : []))
        capture("unit-camera-zoom")
        whileZoomed?()
        point(0.5, 0.5).doubleTap()
        expectValue(canvas, "全缸，水平位置 50%")
        XCTAssertFalse(scale.exists)
        tapInViewport(balanced)
        expectValue(canvas, "适中，水平位置 50%")
    }

    private func checkPowerLayout(_ outlets: [XCUIElement], portraitSource: Bool) {
        let canvas = app.buttons["live.canvas"]
        let plan = app.buttons["live.power.plan"], stop = app.buttons["live.power.stop"]
        let controls = outlets + [plan, stop, app.buttons["live.power.feeder"], app.buttons["live.power.refresh"]]
        let modes = [("fit", "全缸"), ("fill", "铺满"), ("balanced", "适中")]
        func checkDock(wide: Bool) {
            XCTAssertTrue(plan.waitForExistence(timeout: 6))
            XCTAssertTrue(stop.waitForExistence(timeout: 6))
            XCTAssertTrue(stop.wait(for: \.isHittable, toEqual: true, timeout: 4))
            checkLiveFrames([canvas] + controls)
            let video = canvas.frame
            if wide {
                XCTAssertLessThanOrEqual(video.maxX, plan.frame.minX + 1)
            } else {
                XCTAssertLessThanOrEqual(video.maxY, plan.frame.minY + 1)
                XCTAssertGreaterThanOrEqual(video.width, app.frame.width * 0.95)
                if !portraitSource {
                    let pickers = modes.map { app.buttons["live.framing." + $0.0] }
                    for picker in pickers {
                        XCTAssertTrue(picker.waitForExistence(timeout: 4))
                        XCTAssertLessThanOrEqual(picker.frame.maxY, video.minY + 1)
                    }
                    // The 16:9 fixture should fit at full width wherever there is
                    // enough room between the picker and the device card.
                    let gap = plan.frame.minY - pickers[0].frame.maxY
                    XCTAssertGreaterThanOrEqual(video.height, min(video.width * 9 / 16, gap - 32) - 2)
                }
            }
        }
        if !portraitSource {
            for (mode, title) in modes {
                tapInViewport(app.buttons["live.framing." + mode])
                expectValue(canvas, title + "，水平位置 50%")
                checkDock(wide: false)
                if mode == "fit" { checkLivePicture("power-fit", in: canvas.frame) }
                capture("unit-camera-power-" + mode)
            }
        } else {
            checkDock(wide: false)
        }
        do {
            XCUIDevice.shared.orientation = .landscapeLeft
            defer { XCUIDevice.shared.orientation = .portrait }
            XCTAssertGreaterThan(app.frame.width, app.frame.height)
            checkDock(wide: true)
            // App-only captures can keep the portrait crop after rotation.
            let landscape = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            landscape.name = "unit-camera-power-wide"
            landscape.lifetime = .keepAlways
            add(landscape)
        }
        XCTAssertLessThan(app.frame.width, app.frame.height)
        checkDock(wide: false)
    }

    private func checkPowerRecovery(_ outlets: [XCUIElement], _ signal: (String) throws -> Void) throws {
        let status = app.staticTexts["live.power.status"]
        let refresh = app.buttons["live.power.refresh"]
        XCTAssertTrue(status.waitForExistence(timeout: 6))
        XCTAssertTrue(status.label.contains("暂无近期上报"), status.label)
        XCTAssertTrue(refresh.waitForExistence(timeout: 6))
        XCTAssertTrue(refresh.isEnabled)
        XCTAssertFalse(app.buttons["live.gifts"].exists)
        checkLiveFrames(outlets + [status, refresh, app.buttons["live.power"]])
        for outlet in outlets {
            XCTAssertFalse(outlet.isEnabled)
            XCTAssertEqual(outlet.value as? String, "暂无读数")
        }
        capture("unit-camera-power-unavailable")
        // A finger landing on a disabled one-tap switch must neither issue a
        // command nor pass through the panel to the underlying video gesture.
        tapInViewport(app.buttons["live.power.3"])
        XCTAssertFalse(app.buttons["live.power.confirm"].exists)
        XCTAssertTrue(refresh.isHittable)
        try signal("power-online")
        tapInViewport(refresh)
        let lamp = app.buttons["live.power.3"]
        XCTAssertTrue(lamp.wait(for: \.isEnabled, toEqual: true, timeout: 8))
        XCTAssertFalse(status.label.contains("暂无近期上报"))
        XCTAssertTrue(app.staticTexts["live.status"].exists)
        capture("unit-camera-power-restored")
    }

    private func cameraFixtureBase() throws -> String {
        let env = ProcessInfo.processInfo.environment
        let port = try XCTUnwrap(env["GH_TRIAL_LOCAL_PORT"])
        let fixtureID = try XCTUnwrap(env["GH_TRIAL_FIXTURE"])
        return "http://127.0.0.1:" + port + "/trial-check/" + fixtureID + "/test/"
    }

    private func signalCamera(_ step: String) throws {
        let url = try XCTUnwrap(URL(string: cameraFixtureBase() + "room-peer/" + step))
        let timeout: TimeInterval = step == "hub" ? 24 : 12
        var request = URLRequest(url: url, timeoutInterval: timeout)
        request.httpMethod = "POST"
        let done = expectation(description: "isolated room step " + step)
        URLSession.shared.dataTask(with: request) { _, response, error in
            XCTAssertNil(error)
            XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 204, step)
            done.fulfill()
        }.resume()
        wait(for: [done], timeout: timeout + 3)
    }

    func testUnitCameraGestures() throws {
        guard ProcessInfo.processInfo.environment["GH_TRIAL_LOCAL_PORT"] != nil else {
            throw XCTSkip("Requires the isolated unit camera relay")
        }
        try fixtureHome()
        try fixtureLogin("NEUTRAL")
        press("直播")
        let preview = app.buttons["live.hub.open"]
        let close = app.buttons["live.close"]
        let canvas = app.buttons["live.canvas"]
        let playing = app.staticTexts["live.status"]
        func checkPlaza(file: StaticString = #filePath, line: UInt = #line) {
            let dismiss = app.buttons["live.plaza.close"]
            XCTAssertTrue(dismiss.waitForExistence(timeout: 6), file: file, line: line)
            XCTAssertTrue(app.buttons["live.plaza.room.razor"].waitForExistence(timeout: 5), file: file, line: line)
            let rows = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'live.plaza.room.'"))
            XCTAssertEqual(rows.count, 1, "Sibling pages must share one room", file: file, line: line)
            tapInViewport(dismiss)
            XCTAssertTrue(dismiss.waitForNonExistence(timeout: 6))
        }
        func checkCleanScreen(from x: CGFloat, file: StaticString = #filePath, line: UInt = #line) {
            guard let before = canvas.value as? String else {
                XCTFail("Missing live camera framing", file: file, line: line)
                return
            }
            point(x, 0.48).press(forDuration: 0.06, thenDragTo: point(0.78, 0.48))
            XCTAssertTrue(close.waitForNonExistence(timeout: 5), file: file, line: line)
            XCTAssertFalse(app.buttons["live.power"].exists)
            XCTAssertTrue(canvas.exists, "The room must stay open", file: file, line: line)
            expectValue(canvas, before)
            point(1 - x, 0.48).press(forDuration: 0.06, thenDragTo: point(0.22, 0.48))
            XCTAssertTrue(close.waitForExistence(timeout: 5), file: file, line: line)
            XCTAssertTrue(playing.waitForExistence(timeout: 8))
            expectValue(canvas, before)
        }
        XCTAssertTrue(preview.waitForExistence(timeout: 15))
        func hub(_ x: CGFloat, _ y: CGFloat) -> XCUICoordinate {
            preview.coordinate(withNormalizedOffset: CGVector(dx: x, dy: y))
        }
        hub(0.8, 0.5).press(forDuration: 0.06, thenDragTo: hub(0.22, 0.5))
        checkPlaza()
        XCTAssertTrue(preview.waitForExistence(timeout: 8))
        XCTAssertFalse(close.exists)
        hub(0.5, 0.32).press(forDuration: 0.06, thenDragTo: hub(0.5, 0.76))
        checkPlaza()
        XCTAssertTrue(preview.waitForExistence(timeout: 8))
        XCTAssertFalse(close.exists)
        hub(0.5, 0.72).press(forDuration: 0.06, thenDragTo: hub(0.5, 0.29))
        XCTAssertTrue(close.waitForExistence(timeout: 8))
        XCTAssertTrue(playing.waitForExistence(timeout: 30))
        tapInViewport(app.buttons["live.framing.fit"])
        expectValue(canvas, "全缸，水平位置 50%")
        checkCleanScreen(from: 0.24)
        point(0.76, 0.48).press(forDuration: 0.06, thenDragTo: point(0.22, 0.48))
        checkPlaza()
        XCTAssertTrue(close.waitForExistence(timeout: 6))
        point(0.5, 0.66).press(forDuration: 0.06, thenDragTo: point(0.5, 0.30))
        checkPlaza()
        XCTAssertTrue(playing.waitForExistence(timeout: 8))
        checkLandscapeSourceFraming {
            self.tapInViewport(self.app.buttons["live.more"])
            XCTAssertTrue(self.app.buttons["live.power"].waitForExistence(timeout: 5))
            checkCleanScreen(from: 0.05)
            XCTAssertTrue(self.app.staticTexts["live.framing.zoom"].exists)
        }
        point(0.5, 0.34).press(forDuration: 0.06, thenDragTo: point(0.5, 0.71))
        XCTAssertTrue(close.waitForNonExistence(timeout: 6))
        XCTAssertTrue(preview.waitForExistence(timeout: 8))
        XCTAssertFalse(canvas.exists)

        // A second camera goes live while the hub is open. Switching previews
        // must stay outside the room, then paging must start a new live visit.
        try signalCamera("publish-second")
        let first = app.buttons["live.hub.pet.razor"], second = app.buttons["live.hub.pet.guppy"]
        XCTAssertTrue(second.waitForExistence(timeout: 20))
        hub(0.5, 0.72).press(forDuration: 0.06, thenDragTo: hub(0.5, 0.29))
        XCTAssertTrue(second.wait(for: \.isSelected, toEqual: true, timeout: 6))
        XCTAssertFalse(close.exists)
        hub(0.5, 0.32).press(forDuration: 0.06, thenDragTo: hub(0.5, 0.76))
        XCTAssertTrue(first.wait(for: \.isSelected, toEqual: true, timeout: 6))
        tapInViewport(preview)
        func expectRoom(_ title: String) {
            let follow = app.buttons.matching(NSPredicate(format: "identifier == %@ AND label == %@", "live.follow", "关注" + title))
            XCTAssertTrue(follow.firstMatch.waitForExistence(timeout: 30), "Missing visit to " + title)
            XCTAssertTrue(playing.waitForExistence(timeout: 8))
        }
        expectRoom("栗子、同缸伙伴")
        point(0.5, 0.66).press(forDuration: 0.06, thenDragTo: point(0.5, 0.30))
        expectRoom("星点")
        capture("unit-camera-swiped-second")
        point(0.5, 0.34).press(forDuration: 0.06, thenDragTo: point(0.5, 0.71))
        expectRoom("栗子、同缸伙伴")
        tapInViewport(close)
        XCTAssertTrue(preview.waitForExistence(timeout: 8))
    }

    func testKeeperDiary() throws {
        _ = try cameraFixtureBase()
        try fixtureHome()
        try fixtureLogin("NEUTRAL")
        tapInViewport(app.buttons["keeper.open.razor"])
        let film = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "keeper.film.")).firstMatch
        XCTAssertTrue(film.waitForExistence(timeout: 10))
        capture("diary-cover")
        tapInViewport(film)
        let caption = app.staticTexts["keeper.diary.caption"].firstMatch
        XCTAssertTrue(caption.waitForExistence(timeout: 8))
        let opening = caption.label
        let changed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label != %@", opening), object: caption)
        XCTAssertEqual(XCTWaiter.wait(for: [changed], timeout: 12), .completed)
        capture("diary-movie")
        tapInViewport(app.buttons["keeper.diary.photos"])
        let next = app.buttons["keeper.diary.next"]
        XCTAssertTrue(next.waitForExistence(timeout: 6))
        if !next.isHittable { app.swipeUp() }
        let back = app.buttons["keeper.diary.previous"]
        for _ in 0..<2 where back.isEnabled { back.tap() }
        XCTAssertEqual(caption.label, opening)
        next.tap()
        let middle = caption.label
        XCTAssertNotEqual(opening, middle)
        next.tap()
        XCTAssertFalse(next.isEnabled)
        XCTAssertFalse([opening, middle].contains(caption.label))
        capture("diary-punchline")
        back.tap()
        XCTAssertEqual(caption.label, middle)
        tapInViewport(app.buttons["keeper.diary.movie"])
        XCTAssertTrue(app.descendants(matching: .any)["影像日记播放"].firstMatch.waitForExistence(timeout: 8))
    }

    func testFeederControls() throws {
        try fixtureHome()
        try fixtureLogin("NEUTRAL")
        app.swipeUp()
        XCTAssertTrue(app.staticTexts["live.status"].firstMatch.waitForExistence(timeout: 30))
        tapInViewport(app.buttons["live.enter"])
        tapInViewport(app.buttons["live.more"])
        if !app.buttons["live.power"].waitForExistence(timeout: 4), app.buttons["live.more"].isHittable {
            tapInViewport(app.buttons["live.more"])
        }
        tapInViewport(app.buttons["live.power"])
        tapInViewport(app.buttons["live.power.feeder"])
        let automatic = app.switches["live.feeder.automatic"].firstMatch
        let feed = app.buttons["live.feeder.feed"]
        let confirm = app.buttons["live.feeder.confirm"]
        func ready() {
            XCTAssertTrue(feed.waitForExistence(timeout: 8))
            XCTAssertTrue(feed.wait(for: \.isEnabled, toEqual: true, timeout: 16))
            XCTAssertTrue(feed.label.contains("0.5"))
            XCTAssertTrue(app.buttons["live.feeder.stop"].isHittable)
        }
        func toggle(to value: String) {
            XCTAssertTrue(automatic.wait(for: \.isEnabled, toEqual: true, timeout: 8))
            let offset = CGVector(dx: max(0.5, 1 - 22 / automatic.frame.width), dy: 0.5)
            automatic.coordinate(withNormalizedOffset: offset).tap()
            expectValue(automatic, value)
            ready()
        }
        func manual() {
            tapInViewport(feed)
            tapInViewport(confirm)
            XCTAssertTrue(confirm.waitForNonExistence(timeout: 4))
            ready()
        }
        expectValue(automatic, "1")
        ready()
        capture("feeder-automatic")
        toggle(to: "0")
        capture("feeder-manual")
        tapInViewport(feed)
        tapInViewport(app.buttons["live.feeder.cancel"])
        ready()
        try signalCamera("feeder-cancel")
        manual()
        try signalCamera("feeder-off")
        toggle(to: "1")
        try signalCamera("feeder-on")
        manual()
        expectValue(automatic, "1")
        capture("feeder-after-receipts")
    }

    func testSmartCare() throws {
        guard ProcessInfo.processInfo.environment["GH_TRIAL_LOCAL_PORT"] != nil else {
            throw XCTSkip("Requires an isolated adopter and simulated devices")
        }
        try fixtureHome()
        try fixtureLogin("NEUTRAL")
        app.swipeUp()
        XCTAssertTrue(app.staticTexts["live.status"].firstMatch.waitForExistence(timeout: 30))
        tapInViewport(app.buttons["live.enter"])
        tapInViewport(app.buttons["live.more"])
        // A first-launch system prompt may consume the first tap.
        if !app.buttons["live.power"].waitForExistence(timeout: 4), app.buttons["live.more"].isHittable {
            tapInViewport(app.buttons["live.more"])
        }
        tapInViewport(app.buttons["live.power"])
        let plan = app.buttons["live.power.plan"]
        XCTAssertTrue(plan.waitForExistence(timeout: 8))
        capture("smart-entry")
        tapInViewport(plan)
        let edit = app.buttons["keeper.smart.edit"]
        XCTAssertTrue(edit.waitForExistence(timeout: 8))
        capture("smart-overview")
        tapInViewport(edit)
        for name in ["feed", "light", "bask", "oxygen"] {
            let control = app.switches["keeper.smart." + name].firstMatch
            XCTAssertTrue(control.waitForExistence(timeout: 5))
            XCTAssertEqual(control.value as? String, "1")
        }
        let oxygen = app.switches["keeper.smart.oxygen"].firstMatch
        // Drag the switch thumb, not the SwiftUI label spanning the row.
        let thumb = oxygen.coordinate(withNormalizedOffset: CGVector(dx: 0.96, dy: 0.5))
        thumb.press(forDuration: 0.25, thenDragTo: thumb.withOffset(CGVector(dx: -38, dy: 0)),
                    withVelocity: .slow, thenHoldForDuration: 0.2)
        expectValue(oxygen, "0")
        capture("smart-modes")
        func reveal(_ element: XCUIElement) {
            for _ in 0..<7 {
                if element.exists && element.isHittable { return }
                point(0.45, 0.78).press(forDuration: 0.12, thenDragTo: point(0.45, 0.40),
                    withVelocity: .slow, thenHoldForDuration: 0.15)
            }
            XCTAssertTrue(element.isHittable)
        }
        let day = app.buttons["keeper.smart.day.7"]
        reveal(day)
        XCTAssertTrue(day.isSelected)
        day.tap()
        XCTAssertFalse(day.isSelected)
        capture("smart-portions")
        let save = app.buttons["keeper.smart.save"]
        let start = app.buttons["keeper.smart.start"]
        reveal(save)
        XCTAssertFalse(start.isEnabled)
        XCTAssertTrue(save.isEnabled)
        save.tap()
        press("确认保存")
        // The first request is dropped before commit. Keep the form and edits in place.
        let recheck = app.buttons["keeper.smart.recheck"]
        XCTAssertTrue(recheck.waitForExistence(timeout: 10))
        XCTAssertFalse(save.isEnabled)
        capture("smart-unconfirmed")
        recheck.tap()
        XCTAssertTrue(recheck.waitForNonExistence(timeout: 8))
        reveal(save)
        XCTAssertTrue(save.isEnabled)
        save.tap()
        press("确认保存")
        let notice = app.staticTexts["keeper.plan.notice"]
        let status = app.staticTexts["keeper.smart.status"]
        let independent = app.staticTexts["keeper.smart.independent"]
        XCTAssertTrue(notice.waitForExistence(timeout: 8))
        XCTAssertTrue(notice.label.contains("已保存"), notice.label)
        XCTAssertTrue(notice.label.contains("未启用"), notice.label)
        XCTAssertEqual(status.label, "已保存 · 未启用")
        XCTAssertTrue(independent.label.contains("11:00") && independent.label.contains("17:00"), independent.label)
        capture("smart-saved")
        try signalCamera("smart-saved")

        tapInViewport(edit)
        expectValue(oxygen, "0")
        reveal(day)
        XCTAssertFalse(day.isSelected)
        reveal(save)
        let lamp = app.switches["keeper.smart.lampCheck"].firstMatch
        let meal = app.switches["keeper.smart.mealCheck"].firstMatch
        XCTAssertEqual(lamp.value as? String, "0")
        XCTAssertEqual(meal.value as? String, "0")
        XCTAssertFalse(start.isEnabled)
        lamp.coordinate(withNormalizedOffset: CGVector(dx: 0.92, dy: 0.5)).tap()
        expectValue(lamp, "1")
        XCTAssertFalse(start.isEnabled)
        meal.coordinate(withNormalizedOffset: CGVector(dx: 0.92, dy: 0.5)).tap()
        expectValue(meal, "1")
        XCTAssertTrue(start.isEnabled)
        capture("smart-confirmed")
        start.tap()
        press("确认启用")
        XCTAssertTrue(notice.waitForExistence(timeout: 8))
        XCTAssertTrue(notice.label.contains("已启用"), notice.label)
        XCTAssertEqual(status.label, "已启用")
        XCTAssertFalse(independent.exists)
        capture("smart-enabled")

        // Reopen the plan from the live room to verify a fresh read without a success notice.
        app.navigationBars.buttons["关闭"].tap()
        XCTAssertTrue(status.waitForNonExistence(timeout: 6))
        tapInViewport(plan)
        XCTAssertTrue(status.waitForExistence(timeout: 8))
        XCTAssertEqual(status.label, "已启用")
        XCTAssertFalse(independent.exists)
        XCTAssertFalse(notice.exists)
        capture("smart-reopened")
    }

    func testUnitPower() throws {
        try checkCameraPlayback(powerOnly: true)
    }

    func testUnitCameraLowSource() throws {
        guard ProcessInfo.processInfo.environment["GH_TRIAL_LOCAL_PORT"] != nil else {
            throw XCTSkip("Requires the isolated low-resolution camera relay")
        }
        try fixtureHome()
        try fixtureLogin("NEUTRAL")
        press("直播")
        let preview = app.buttons["live.hub.open"]
        XCTAssertTrue(preview.waitForExistence(timeout: 15))
        tapInViewport(preview)
        XCTAssertTrue(app.buttons["live.close"].waitForExistence(timeout: 8))
        let resolution = app.staticTexts["live.resolution"]
        XCTAssertTrue(resolution.waitForExistence(timeout: 30))
        XCTAssertEqual(resolution.label, "426 × 240")
        tapInViewport(app.buttons["live.more"])
        let quality = app.buttons["live.quality"]
        tapInViewport(quality)
        // Wait for a fresh room poll with both the source dimensions and a two-digit sample age.
        try signalCamera("low-source")
        let water = app.descendants(matching: .any)["live.water"].firstMatch
        XCTAssertTrue(water.waitForExistence(timeout: 10))
        XCTAssertEqual(water.label, "最新水温 26.0 °C")
        let age = water.value as? String
        XCTAssertTrue((10...29).contains { age == "\($0)秒前采样" })
        XCTAssertTrue(app.staticTexts["live.quality.info"].label.contains(resolution.label))
        let auto = app.buttons["live.quality.auto"], high = app.buttons["live.quality.high"]
        XCTAssertTrue(auto.isEnabled && high.isEnabled)
        XCTAssertEqual(high.value as? String, "240p")
        XCTAssertEqual(app.staticTexts["live.quality.hint"].label, "直播源当前最高为 240p")
        XCTAssertEqual(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'live.quality.'")).count, 2)
        checkLiveFrames([water, resolution, auto, high])
        capture("unit-camera-quality-240p")
        tapInViewport(high)
        XCTAssertTrue(high.waitForNonExistence(timeout: 5))
        expectValue(quality, "原画")
        XCTAssertEqual(resolution.label, "426 × 240")
        checkLivePicture("low-source-original")
    }

    func testUnitCameraPlayback() throws {
        try checkCameraPlayback(powerOnly: false)
    }

    private func checkCameraPlayback(powerOnly: Bool) throws {
        guard ProcessInfo.processInfo.environment["GH_TRIAL_LOCAL_PORT"] != nil else {
            throw XCTSkip("Requires the isolated unit camera relay")
        }
        try fixtureHome()
        try fixtureLogin("NEUTRAL")
        point(0.8, 0.40).press(forDuration: 0.06, thenDragTo: point(0.2, 0.41))
        XCTAssertTrue(app.buttons["profile.follow"].waitForExistence(timeout: 6))
        press("返回")
        // The same fixture stream is available from discovery, pets and the live hub.
        let playing = app.staticTexts["live.status"].firstMatch
        app.swipeUp()
        XCTAssertTrue(playing.waitForExistence(timeout: 30))
        let portrait = app.buttons["看全缸"].exists
        if portrait { app.buttons["看全缸"].tap() }
        XCTAssertTrue(app.buttons["铺满屏幕"].exists)
        capture("unit-camera-discover-inline")
        if !portrait {
            app.buttons["铺满屏幕"].tap()
            XCTAssertTrue(app.buttons["看全缸"].exists)
        }
        tapInViewport(app.buttons["live.enter"])
        XCTAssertTrue(app.buttons["live.close"].waitForExistence(timeout: 8))
        XCTAssertTrue(playing.waitForExistence(timeout: 30))
        checkLivePicture("preview-to-room")
        let fixtureBase = try cameraFixtureBase()
        func showTools() {
            tapInViewport(app.buttons["live.more"])
            XCTAssertTrue(app.buttons["live.power"].waitForExistence(timeout: 6))
        }
        let count = try XCTUnwrap(URL(string: fixtureBase + "playlist-count"))
        let reused = expectation(description: "preview and room share one HLS authorization across variants")
        URLSession.shared.dataTask(with: count) { data, _, _ in
            if data == Data("1".utf8) { reused.fulfill() }
        }.resume()
        wait(for: [reused], timeout: 6)
        showTools()
        let roomFrame = powerOnly ? app.buttons["live.canvas"].frame : nil
        tapInViewport(app.buttons["live.power"])
        let heater = app.buttons["live.power.1"], pump = app.buttons["live.power.2"]
        let lamp = app.buttons["live.power.3"], basking = app.buttons["live.power.4"]
        XCTAssertTrue(lamp.waitForExistence(timeout: 8))
        XCTAssertTrue(basking.waitForExistence(timeout: 8))
        XCTAssertEqual(basking.label, "晒背灯")
        let outlets = [heater, pump, lamp, basking]
        if powerOnly { checkPowerLayout(outlets, portraitSource: portrait) }
        try checkPowerRecovery(outlets, signalCamera)
        XCTAssertFalse(heater.isEnabled)
        XCTAssertEqual(heater.value as? String, "启动保护中")
        XCTAssertTrue(pump.isEnabled)
        XCTAssertEqual(pump.value as? String, "已开启")
        XCTAssertEqual(lamp.value as? String, "已关闭")
        XCTAssertEqual(basking.value as? String, "已关闭")
        tapInViewport(pump)
        let confirm = app.buttons["live.power.confirm"]
        XCTAssertTrue(confirm.waitForExistence(timeout: 4))
        if powerOnly { checkLiveFrames([app.buttons["live.canvas"], confirm, app.buttons["live.power.refresh"]]) }
        press("取消")
        tapInViewport(basking)
        XCTAssertTrue(app.staticTexts["要开启晒背灯吗？"].waitForExistence(timeout: 4))
        XCTAssertTrue(confirm.isEnabled)
        press("取消")
        expectValue(basking, "已关闭")
        tapInViewport(basking)
        tapInViewport(confirm)
        expectValue(basking, "已开启")
        XCTAssertEqual(lamp.value as? String, "已关闭")
        XCTAssertTrue(lamp.wait(for: \.isEnabled, toEqual: true, timeout: 6))
        capture("unit-camera-basking-confirmed")
        tapInViewport(lamp)
        expectValue(lamp, "已开启")
        XCTAssertEqual(basking.value as? String, "已开启")
        XCTAssertTrue(playing.exists)
        capture("unit-camera-lamp-confirmed")
        tapInViewport(app.buttons["live.power"])
        XCTAssertFalse(lamp.waitForExistence(timeout: 1))
        XCTAssertTrue(app.buttons["live.gifts"].waitForExistence(timeout: 5))
        if let roomFrame {
            let video = app.buttons["live.canvas"].frame
            XCTAssertEqual(video.width, roomFrame.width, accuracy: 2)
            XCTAssertEqual(video.height, roomFrame.height, accuracy: 2)
            XCTAssertTrue(playing.waitForExistence(timeout: 6))
            capture("unit-camera-power-closed")
        }
        tapInViewport(app.buttons["live.close"])
        XCTAssertTrue(app.buttons["live.enter"].waitForExistence(timeout: 15))
        if powerOnly { return }
        press("我的爱宠")
        XCTAssertTrue(playing.waitForExistence(timeout: 30))
        press("直播")
        let closeLive = app.buttons["live.close"]
        let preview = app.buttons["live.hub.open"]
        let unitPreview = app.buttons["live.hub.pet.razor"]
        let followed = app.buttons["live.hub.followed"]
        let recent = app.buttons["live.hub.recent"]
        func assertAllRooms() {
            XCTAssertTrue(preview.waitForExistence(timeout: 10))
            XCTAssertTrue(unitPreview.waitForExistence(timeout: 8))
            XCTAssertFalse(app.buttons["live.hub.featured"].exists)
            XCTAssertFalse(app.buttons["精选"].exists)
            let filters = app.buttons.matching(NSPredicate(format:
                "identifier IN %@ OR identifier BEGINSWITH 'live.hub.species.'",
                ["live.hub.followed", "live.hub.recent", "live.hub.popular"] as NSArray))
            XCTAssertTrue(filters.allElementsBoundByIndex.allSatisfy { !$0.isSelected },
                          "All units should be visible without a selected filter")
        }
        XCTAssertTrue(preview.waitForExistence(timeout: 15))
        assertAllRooms()
        XCTAssertEqual(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'live.hub.pet.'")).count, 1,
                       "Two public pet pages in one tank must share a preview")
        XCTAssertFalse(closeLive.exists)
        let connecting = app.staticTexts.matching(NSPredicate(
            format: "label CONTAINS '连接直播间' OR label CONTAINS '缓冲'")).firstMatch
        XCTAssertTrue(connecting.waitForNonExistence(timeout: 25))
        XCTAssertTrue(app.activityIndicators.firstMatch.waitForNonExistence(timeout: 25))
        capture("unit-camera-live-hub")
        tapInViewport(followed)
        XCTAssertTrue(followed.wait(for: \.isSelected, toEqual: true, timeout: 5))
        XCTAssertTrue(preview.waitForNonExistence(timeout: 6))
        XCTAssertTrue(app.staticTexts["关注的饲养单元暂未开播"].firstMatch.waitForExistence(timeout: 6))
        tapInViewport(followed)
        XCTAssertTrue(followed.wait(for: \.isSelected, toEqual: false, timeout: 5))
        assertAllRooms()
        tapInViewport(unitPreview)
        try signalCamera("hub")
        XCTAssertFalse(closeLive.exists)
        tapInViewport(preview)
        XCTAssertTrue(closeLive.waitForExistence(timeout: 8))
        XCTAssertTrue(playing.waitForExistence(timeout: 30))
        let resolution = app.staticTexts["live.resolution"]
        XCTAssertTrue(resolution.waitForExistence(timeout: 5))
        let highSizes = [portrait ? "720 × 1440" : "1280 × 720"]
        // FFmpeg encodes even pixel widths. AVPlayer can apply its pixel
        // aspect ratio and present 16:9 video at 853⅓ × 480 points.
        let standardSizes = portrait ? ["480 × 960"] : ["853 × 480", "854 × 480"]
        let smoothSizes = [portrait ? "360 × 720" : "640 × 360"]
        XCTAssertTrue(highSizes.contains(resolution.label), "Expected original on startup: \(resolution.label)")
        XCTAssertTrue(app.buttons["live.more"].exists)
        XCTAssertTrue(app.buttons["live.share"].waitForExistence(timeout: 5))
        capture("unit-camera-live-tab")
        try checkRoomInteraction(signalCamera)
        point(0.5, 0.5).tap()
        XCTAssertTrue(closeLive.waitForNonExistence(timeout: 4))
        point(0.5, 0.5).tap()
        XCTAssertTrue(closeLive.waitForExistence(timeout: 4))
        if !portrait { checkLandscapeSourceFraming() }
        showTools()
        if !portrait {
            XCTAssertTrue(app.buttons["铺满屏幕"].waitForExistence(timeout: 4))
            tapInViewport(app.buttons["铺满屏幕"])
        }
        XCTAssertTrue(app.buttons["看全缸"].exists)
        if !portrait {
            tapInViewport(app.buttons["看全缸"])
            XCTAssertTrue(app.buttons["铺满屏幕"].waitForExistence(timeout: 4))
        }
        let effects = app.buttons["live.effects"]
        tapInViewport(effects)
        for look in ["暖阳", "柔光", "去粉", "碧水", "夜观", "原画", "清透"] {
            press(look)
            XCTAssertEqual(effects.value as? String, look)
            XCTAssertTrue(playing.exists)
            let compare = app.buttons["live.effects.compare"]
            if look == "原画" {
                XCTAssertTrue(compare.waitForNonExistence(timeout: 4))
            } else if look == "去粉" {
                let strength = app.sliders["live.effects.strength"]
                XCTAssertTrue(strength.waitForExistence(timeout: 4))
                checkLiveFrames([compare, strength, effects])
                strength.adjust(toNormalizedSliderPosition: 0.46)
                tapInViewport(compare)
                XCTAssertEqual(compare.label, "恢复特效")
                XCTAssertFalse(strength.isEnabled)
                tapInViewport(compare)
                XCTAssertTrue(strength.isEnabled)
                XCTAssertEqual(effects.value as? String, look)
            }
            capture("unit-camera-look-" + look)
        }
        tapInViewport(effects)
        let quality = app.buttons["live.quality"]
        XCTAssertTrue(quality.waitForExistence(timeout: 6))
        let smooth = app.buttons["live.quality.smooth"]
        for (key, title, validSizes) in [
            ("high", "原画", highSizes), ("standard", "标清", standardSizes),
            ("smooth", "流畅", smoothSizes), ("auto", "自动", highSizes)
        ] {
            tapInViewport(quality)
            let choice = app.buttons["live.quality." + key]
            if key == "high" {
                XCTAssertTrue(app.staticTexts["live.quality.info"].label.contains(resolution.label))
                // The first room request starts transcoding. Wait for both variants.
                let ready = XCTNSPredicateExpectation(
                    predicate: NSPredicate(format: "exists == true AND enabled == true"), object: smooth)
                XCTAssertEqual(XCTWaiter.wait(for: [ready], timeout: 30), .completed)
            }
            XCTAssertTrue(choice.waitForExistence(timeout: 6))
            XCTAssertTrue(choice.isEnabled)
            if key == "high" {
                let choices = ["auto", "high", "standard", "smooth"].map { app.buttons["live.quality." + $0] }
                checkLiveFrames(choices + [quality, app.buttons["live.share"]])
                let height = choices[0].frame.height
                XCTAssertGreaterThanOrEqual(height, 44)
                for option in choices.dropFirst() {
                    XCTAssertEqual(option.frame.height, height, accuracy: 1, "Unequal live quality buttons")
                }
                capture("unit-camera-quality-menu")
            }
            tapInViewport(choice)
            XCTAssertTrue(choice.waitForNonExistence(timeout: 5))
            // Match the new player item's actual presentation size. A selection
            // label alone can change while the old stream is still on screen.
            let selected = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", title), object: quality)
            let displayed = XCTNSPredicateExpectation(
                predicate: NSPredicate(format: "exists == true AND label IN %@", validSizes as NSArray), object: resolution)
            XCTAssertEqual(XCTWaiter.wait(for: [selected, displayed], timeout: 22), .completed,
                           "\(title) did not become active. Last size: \(resolution.exists ? resolution.label : "none")")
            XCTAssertTrue(playing.waitForExistence(timeout: 6))
            XCTAssertTrue(validSizes.contains(resolution.label))
            if key == "standard" { checkLivePicture("high-to-standard") }
            capture("unit-camera-quality-" + key)
        }
        XCUIDevice.shared.orientation = .landscapeLeft
        defer { XCUIDevice.shared.orientation = .portrait }
        XCTAssertGreaterThan(app.frame.width, app.frame.height)
        XCTAssertTrue(playing.waitForExistence(timeout: 6))
        let canvas = app.buttons["live.canvas"].frame
        XCTAssertEqual(canvas.width, app.frame.width, accuracy: 2)
        XCTAssertEqual(canvas.height, app.frame.height, accuracy: 2)
        let landscape = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        landscape.name = "unit-camera-wide"
        landscape.lifetime = .keepAlways
        add(landscape)
        XCUIDevice.shared.orientation = .portrait
        XCTAssertLessThan(app.frame.width, app.frame.height)
        tapInViewport(closeLive)
        XCTAssertTrue(preview.waitForExistence(timeout: 12))
        tapInViewport(recent)
        XCTAssertTrue(recent.wait(for: \.isSelected, toEqual: true, timeout: 5))
        XCTAssertTrue(preview.waitForExistence(timeout: 8))
        XCTAssertTrue(unitPreview.isSelected)
        XCTAssertFalse(closeLive.exists)
        capture("unit-camera-live-recent")
        tapInViewport(recent)
        XCTAssertTrue(recent.wait(for: \.isSelected, toEqual: false, timeout: 5))
        assertAllRooms()
        press("遇见")
        press("直播间")
        XCTAssertTrue(app.staticTexts["live.status"].waitForExistence(timeout: 35))
        showTools()
        let mute = app.buttons["live.mute"]
        XCTAssertTrue(mute.waitForExistence(timeout: 3))
        let initial = mute.value as? String
        tapInViewport(mute)
        let changed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value != %@", initial ?? ""), object: mute)
        XCTAssertEqual(XCTWaiter.wait(for: [changed], timeout: 3), .completed)
        tapInViewport(mute)
        XCTAssertEqual(mute.value as? String, initial)
        capture("unit-camera-playing")
        // Signal the loopback relay to hold one status request until the app times out.
        // HLS segments continue throughout. The player must survive the failed poll.
        let signalURL = try XCTUnwrap(URL(string: fixtureBase + "room-timeout"))
        var signalRequest = URLRequest(url: signalURL, timeoutInterval: 20)
        signalRequest.httpMethod = "POST"
        let interrupted = expectation(description: "one status poll timed out")
        URLSession.shared.dataTask(with: signalRequest) { _, response, _ in
            if (response as? HTTPURLResponse)?.statusCode == 204 { interrupted.fulfill() }
        }.resume()
        wait(for: [interrupted], timeout: 22)
        RunLoop.current.run(until: Date().addingTimeInterval(0.4))
        XCTAssertTrue(app.staticTexts["live.status"].exists, "Room polling interrupted a valid media stream")
        tapInViewport(closeLive)
        XCTAssertTrue(app.buttons["遇见"].waitForExistence(timeout: 5))
        let keeper = app.buttons["keeper.open.razor"]
        XCTAssertTrue(keeper.waitForExistence(timeout: 5)); keeper.tap()
        let film = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "keeper.film.")).firstMatch
        XCTAssertTrue(film.waitForExistence(timeout: 10)); film.tap()
        XCTAssertTrue(app.descendants(matching: .any)["影像日记播放"].firstMatch.waitForExistence(timeout: 8))
        let question = app.descendants(matching: .any)["keeper.question"].firstMatch
        if !question.isHittable { app.swipeUp() }
        enter(question, "最近一次的温度是多少？")
        app.buttons["发送问题"].tap()
        XCTAssertTrue(app.staticTexts["最近一次的温度是多少？"].firstMatch.waitForExistence(timeout: 15))
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format:"label CONTAINS %@", "单凭读数")).firstMatch.waitForExistence(timeout:10))
        capture("keeper-diary-and-owner-answer")
        XCTAssertFalse(app.keyboards.firstMatch.exists)
        let form = app.descendants(matching: .any)["keeper.observation.form"].firstMatch
        for _ in 0..<10 where !form.isHittable {
            point(0.45, 0.74).press(forDuration: 0.1, thenDragTo: point(0.45, 0.43))
        }
        XCTAssertTrue(form.isHittable)
        form.tap()
        let save = app.buttons["保存观察"]
        for _ in 0..<3 where !save.isHittable { app.swipeUp() }
        XCTAssertTrue(save.isHittable)
        save.tap()
        let meal = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@ AND label CONTAINS %@", "进食观察", "观察到进食")).firstMatch
        for _ in 0..<6 where !meal.isHittable {
            point(0.45, 0.74).press(forDuration: 0.1, thenDragTo: point(0.45, 0.43))
        }
        XCTAssertTrue(meal.waitForExistence(timeout: 8))
        press("关闭")
        let options = XCTMeasureOptions()
        options.iterationCount = 3
        measure(metrics: [XCTMemoryMetric(application:app), XCTCPUMetric(application:app)], options:options) {
            nav("朋友")
            press("搜索爱宠")
            let input = app.textFields["pet.search.input"]
            XCTAssertTrue(input.waitForExistence(timeout:5))
            input.tap(); input.typeText("锦龟")
            XCTAssertTrue(app.buttons.matching(NSPredicate(format:"identifier BEGINSWITH %@", "search.pet.")).firstMatch.waitForExistence(timeout:6))
            press("关闭"); nav("消息"); nav("我"); nav("首页")
            XCTAssertTrue(app.buttons["keeper.open.razor"].waitForExistence(timeout:5))
        }
    }
    func testGuestCanOnlyBrowseDiscover() throws {
        try fixtureHome()
        for label in ["我的爱宠","朋友","消息","我","关注","点赞","收藏","已认养","直播间"] {
            press(label)
            XCTAssertTrue(app.buttons["account.submit"].waitForExistence(timeout: 4), "Guest gate: " + label)
            closeAccountSheet()
            XCTAssertTrue(app.buttons["遇见"].waitForExistence(timeout: 4))
        }
        app.collectionViews["pet.feed.pager"].swipeUp()
        XCTAssertTrue(app.staticTexts["1 / 2 · 图文"].waitForExistence(timeout: 6))
    }
    func testSearchEmptyResultsAndAppearancePersistence() throws {
        try fixtureHome()
        try fixtureLogin("NEUTRAL")
        nav("朋友")
        press("搜索爱宠")
        let input = app.textFields["pet.search.input"]
        enter(input, "qa-nonexistent-" + UUID().uuidString.prefix(8))
        XCTAssertTrue(app.staticTexts["没有找到相关结果"].waitForExistence(timeout: 6))
        XCTAssertFalse(app.buttons["search.pet.razor"].exists)
        press("清除搜索")
        XCTAssertTrue(app.buttons["search.pet.razor"].waitForExistence(timeout: 6))
        press("关闭")
        nav("我")
        press("设置")
        let cocoa = app.buttons["theme.cocoa"]
        let apricot = app.buttons["theme.apricot"]
        XCTAssertTrue(cocoa.waitForExistence(timeout: 5))
        cocoa.tap()
        XCTAssertTrue(cocoa.isSelected)
        app.terminate(); app.launch()
        XCTAssertTrue(memberEntry.waitForExistence(timeout: 8))
        nav("我"); press("设置")
        XCTAssertTrue(cocoa.waitForExistence(timeout: 5))
        XCTAssertTrue(cocoa.isSelected)
        apricot.tap()
        XCTAssertTrue(apricot.isSelected)
        press("退出登录")
    }
    func testEmptyFollowingAppearance() throws {
        try fixtureHome()
        tapInViewport(guestEntry)
        XCTAssertTrue(app.buttons["account.submit"].waitForExistence(timeout: 6))
        capture("account-login")
        try fixtureLogin("NEUTRAL", fromSheet: true)
        for theme in ["apricot", "cocoa", "system"] {
            nav("我"); press("设置")
            let option = app.buttons["theme." + theme]
            XCTAssertTrue(option.waitForExistence(timeout: 6))
            option.tap()
            press("完成")
            if theme == "apricot" || theme == "cocoa" {
                capture("member-profile-" + theme)
                nav("消息"); capture("member-inbox-" + theme)
                let unread = app.buttons["inbox.filter.未读"]
                XCTAssertTrue(unread.isHittable)
                nav("朋友"); capture("member-friends-" + theme)
                let heading = app.staticTexts["关注的爱宠"]
                XCTAssertGreaterThan(try textContrast(XCTUnwrap(heading.screenshot().image.cgImage)), 4.5)
            }
            if theme == "apricot" {
                press("搜索爱宠")
                XCTAssertTrue(app.textFields["pet.search.input"].waitForExistence(timeout: 6))
                XCTAssertTrue(app.buttons["search.pet.razor"].waitForExistence(timeout: 8))
                capture("member-search")
                press("关闭")
            }
            nav("首页")
            tapInViewport(memberEntry)
            let discover = app.buttons["去遇见爱宠"]
            XCTAssertTrue(discover.waitForExistence(timeout: 12))
            let title = app.staticTexts["还没有认养或关注的爱宠"]
            XCTAssertTrue(title.isHittable)
            let image = try XCTUnwrap(title.screenshot().image.cgImage)
            XCTAssertGreaterThan(try textContrast(image), 4.5, "Empty-state title in \(theme)")
            XCTAssertTrue(app.buttons["feed.search"].isHittable)
            capture("empty-following-" + theme)
            discover.tap()
            XCTAssertTrue(app.buttons["keeper.open.razor"].waitForExistence(timeout: 8))
            capture("discover-" + theme)
        }
        nav("我"); press("退出登录")
    }

    // Measure the rendered label including the surface behind it. Percentiles discard
    // isolated edge pixels while retaining the solid strokes of the Chinese characters.
    private func textContrast(_ image: CGImage) throws -> Double {
        let space = try XCTUnwrap(CGColorSpace(name: CGColorSpace.sRGB))
        var pixels = [UInt8](repeating: 0, count: image.width * image.height * 4)
        try pixels.withUnsafeMutableBytes { bytes in
            let ctx = try XCTUnwrap(CGContext(data: bytes.baseAddress, width: image.width,
                height: image.height, bitsPerComponent: 8, bytesPerRow: image.width * 4,
                space: space, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue))
            ctx.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        }
        let linear: [Double] = (0...255).map { i in
            let v = Double(i) / 255
            return v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4)
        }
        var values: [Double] = []
        for offset in stride(from: 0, to: pixels.count, by: 4) {
            let r = linear[Int(pixels[offset])]
            let g = linear[Int(pixels[offset + 1])]
            let b = linear[Int(pixels[offset + 2])]
            values.append(0.2126 * r + 0.7152 * g + 0.0722 * b)
        }
        values.sort()
        let bright = values[values.count * 95 / 100]
        let dark = values[values.count * 5 / 100]
        return (bright + 0.05) / (dark + 0.05)
    }

    func testLargeCatalogueGuestPagingAndMemberSearch() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let last = env["GH_TRIAL_SCALE_LAST"], let next = env["GH_TRIAL_SCALE_NEXT"],
              let port = env["GH_TRIAL_LOCAL_PORT"], let fixture = env["GH_TRIAL_FIXTURE"] else {
            throw XCTSkip("Requires the local large catalogue fixture")
        }
        func counts() async throws -> [String:Int] {
            let url = try XCTUnwrap(URL(string:"http://127.0.0.1:\(port)/trial-check/\(fixture)/page-counts"))
            let (data, response) = try await URLSession.shared.data(from: url)
            XCTAssertEqual((response as? HTTPURLResponse)?.value(forHTTPHeaderField: "X-Trial-Fixture"), fixture)
            return try JSONDecoder().decode([String:Int].self, from: data)
        }
        try fixtureHome()
        let initial = try await counts()
        XCTAssertGreaterThan(try XCTUnwrap(initial["first"]), 0)
        XCTAssertEqual(initial["unbounded"], 0)
        let pager = app.collectionViews["pet.feed.pager"]
        for _ in 0..<23 { pager.swipeUp() }
        XCTAssertTrue(app.buttons["keeper.open." + last].waitForExistence(timeout: 6))
        pager.swipeUp()
        XCTAssertTrue(app.buttons["keeper.open." + next].waitForExistence(timeout: 6))
        pager.swipeDown()
        XCTAssertTrue(app.buttons["keeper.open." + last].waitForExistence(timeout: 6))
        let finished = try await counts()
        XCTAssertEqual(finished["following"], try XCTUnwrap(initial["following"]) + 1)
        XCTAssertEqual(finished["unbounded"], 0)
        pager.swipeUp()
        XCTAssertTrue(app.buttons["keeper.open." + next].waitForExistence(timeout: 6))
        press("收藏")
        try fixtureLogin("NEUTRAL", fromSheet: true)
        XCTAssertTrue(app.buttons["keeper.open." + next].waitForExistence(timeout: 6))
        XCTAssertTrue(app.buttons["已收藏"].waitForExistence(timeout: 7))
        let signedIn = try await counts()
        XCTAssertEqual(signedIn["memberFull"], finished["memberFull"])
        app.buttons["feed.search"].tap()
        let input = app.textFields["pet.search.input"]
        enter(input, "饲养视频")
        input.typeText("\n")
        let works = app.buttons.matching(NSPredicate(format:"identifier BEGINSWITH %@", "search.work."))
        XCTAssertTrue(works.firstMatch.waitForExistence(timeout: 7))
        let more = app.buttons["search.more"]
        for _ in 0..<12 {
            if (try await counts())["searchMore"] != signedIn["searchMore"] { break }
            if more.exists && more.isHittable { tapInViewport(more) }
            else { point(0.45, 0.69).press(forDuration: 0.08, thenDragTo: point(0.45, 0.32)) }
        }
        let additional = try await counts()
        XCTAssertGreaterThan(try XCTUnwrap(additional["searchMore"]), try XCTUnwrap(signedIn["searchMore"]))
        press("清除搜索")
        input.typeText("qzx")
        press("清除搜索")
        enter(input, "饲养视频006000")
        XCTAssertTrue(app.staticTexts["没有找到相关结果"].waitForExistence(timeout: 6), "Unpublished work 6000 appeared in search")
        press("清除搜索")
        let title = "饲养视频005995"
        enter(input, title)
        let result = app.buttons.matching(NSPredicate(format:"identifier BEGINSWITH %@ AND label CONTAINS %@", "search.work.", title)).firstMatch
        XCTAssertTrue(result.waitForExistence(timeout: 8))
        result.tap()
        XCTAssertTrue(app.staticTexts[title].firstMatch.waitForExistence(timeout: 6))
        let searched = try await counts()
        XCTAssertEqual(searched["memberFull"], signedIn["memberFull"])
        XCTAssertGreaterThan(try XCTUnwrap(searched["searches"]), try XCTUnwrap(signedIn["searches"]))
        press("关注"); press("收藏")
        XCTAssertTrue(app.buttons["已收藏"].waitForExistence(timeout: 5))
        let expectedPatches = try XCTUnwrap(searched["patches"]) + 2
        var marked = try await counts()
        for _ in 0..<40 where (marked["patches"] ?? 0) < expectedPatches {
            try await Task.sleep(for: .milliseconds(200))
            marked = try await counts()
        }
        XCTAssertEqual(marked["memberFull"], searched["memberFull"])
        XCTAssertEqual(marked["patches"], expectedPatches)
        let bytes = try XCTUnwrap(marked["maxPatchBytes"])
        XCTAssertGreaterThan(bytes, 0)
        XCTAssertLessThan(bytes, 32_000)
        app.buttons["feed.search.back"].tap()
        XCTAssertTrue(app.buttons["keeper.open." + next].waitForExistence(timeout: 6))
        nav("我")
        let saved = app.buttons.matching(NSPredicate(format:"label CONTAINS %@", title)).firstMatch
        XCTAssertTrue(saved.waitForExistence(timeout: 7)); saved.tap()
        XCTAssertTrue(app.staticTexts[title].firstMatch.waitForExistence(timeout: 6), "Opening a saved work showed a different feed card")
        XCTAssertTrue(app.buttons["已关注"].waitForExistence(timeout: 5))
        press("已收藏"); press("已关注")
        nav("我"); press("退出登录")
    }
    private func checkWorkInteraction(_ kind: String) {
        press("点赞")
        XCTAssertTrue(app.buttons["已点赞"].waitForExistence(timeout: 6))
        press("收藏")
        XCTAssertTrue(app.buttons["已收藏"].waitForExistence(timeout: 6))
        let open = app.buttons["work.comments"]
        let close = app.buttons["work.comments.close"]
        let text = kind == "album" ? "第二张真有趣" : "喜欢这段视频"
        tapInViewport(open)
        enter(app.textFields["work.comment.input"], text)
        tapInViewport(app.buttons["work.comment.send"])
        let posted = app.staticTexts[text].firstMatch
        XCTAssertTrue(posted.waitForExistence(timeout: 8))
        capture("comments-" + kind)
        tapInViewport(close)
        XCTAssertTrue(close.waitForNonExistence(timeout: 5))
        tapInViewport(open)
        XCTAssertTrue(posted.waitForExistence(timeout: 8))
        tapInViewport(app.buttons["work.comment.delete"].firstMatch)
        press("删除评论")
        XCTAssertTrue(posted.waitForNonExistence(timeout: 6))
        tapInViewport(close)
        XCTAssertTrue(close.waitForNonExistence(timeout: 5))
        press("已点赞")
        press("已收藏")
    }

    func testLivePublicationFromPC() async throws {
        #if targetEnvironment(simulator)
        let env = ProcessInfo.processInfo.environment
        guard let port = env["GH_TRIAL_LOCAL_PORT"], let fixture = env["GH_TRIAL_FIXTURE"] else {
            throw XCTSkip("Requires the local publication browser")
        }
        func change(_ step: String) async throws -> [String:String] {
            var request = URLRequest(url: URL(string:"http://127.0.0.1:"+port+"/trial-check/"+fixture+"/publication-step/"+step)!)
            request.httpMethod = "POST"
            request.timeoutInterval = 90
            let (data,response) = try await URLSession.shared.data(for:request)
            XCTAssertEqual((response as? HTTPURLResponse)?.statusCode,200)
            return try JSONDecoder().decode([String:String].self,from:data)
        }
        try fixtureHome()
        try fixtureLogin("NEUTRAL")
        tapInViewport(app.buttons["pet.profile.razor"])
        XCTAssertTrue(app.buttons["profile.work.razor"].waitForExistence(timeout: 6))
        let ids = try await change("publish")
        func tile(_ format: String) -> XCUIElement { app.buttons["profile.work." + ids[format]!] }
        for kind in ["video","album","live"] { XCTAssertTrue(tile(kind).waitForExistence(timeout: 12)) }
        tile("video").tap()
        let status = app.staticTexts["media.status." + ids["video"]!]
        XCTAssertTrue(status.waitForExistence(timeout: 12))
        XCTAssertEqual(XCTWaiter.wait(for:[XCTNSPredicateExpectation(predicate:NSPredicate(format:"label CONTAINS %@ OR value CONTAINS %@", "画面就绪","画面就绪"),object:status)],timeout:12),.completed)
        checkWorkInteraction("video")
        app.buttons["profile.works.back"].tap()
        tile("album").tap()
        XCTAssertTrue(app.staticTexts["1 / 2 · 图文"].waitForExistence(timeout:8))
        point(0.79,0.45).press(forDuration:0.08,thenDragTo:point(0.18,0.45))
        XCTAssertTrue(app.staticTexts["2 / 2 · 图文"].waitForExistence(timeout:8))
        checkWorkInteraction("album")
        app.buttons["profile.works.back"].tap()
        tile("live").tap()
        press("进入直播间")
        XCTAssertTrue(app.staticTexts["尚未开播"].waitForExistence(timeout:10))
        app.buttons["live.close"].tap()
        app.buttons["profile.works.back"].tap()
        _ = try await change("edit")
        XCTAssertEqual(XCTWaiter.wait(for:[XCTNSPredicateExpectation(predicate:NSPredicate(format:"label CONTAINS %@", "发布验收图集更新"),object:tile("album"))],timeout:12),.completed)
        _ = try await change("withdraw")
        XCTAssertEqual(XCTWaiter.wait(for:[XCTNSPredicateExpectation(predicate:NSPredicate(format:"exists == false"),object:tile("album"))],timeout:12),.completed)
        XCTAssertTrue(tile("video").exists && tile("live").exists)
        #else
        throw XCTSkip("Local simulator only")
        #endif
    }

    func testColdLaunchFriendsInCocoa() throws {
        #if targetEnvironment(simulator)
        try fixtureHome()
        try fixtureLogin("NEUTRAL")
        let visits = 3
        #else
        try XCTSkipUnless(memberEntry.waitForExistence(timeout: 12), "Requires a signed-in session")
        let visits = 5
        #endif
        let originalArguments = app.launchArguments
        for _ in 0..<visits {
            app.terminate()
            let visit = UUID().uuidString
            app.launchArguments = originalArguments + ["-pet.appearance", "cocoa", "-TrialFriendsTiming", visit, "-TrialFriendsPixels"]
            print("COLD_VISIT", visit)
            app.launch()
            XCTAssertTrue(memberEntry.waitForExistence(timeout: 12))
            app.buttons["nav.friends"].tap()
            XCTAssertTrue(app.buttons["搜索爱宠"].waitForExistence(timeout: 4))
            XCTAssertFalse(memberEntry.exists && memberEntry.isHittable)
            // Keep the return trip outside the one-second display-link sample.
            Thread.sleep(forTimeInterval: 1.1)
            app.buttons["nav.home"].tap()
            XCTAssertTrue(memberEntry.waitForExistence(timeout: 4))
            XCTAssertTrue(memberEntry.isHittable)
        }
        #if targetEnvironment(simulator)
        // Dragging out of the tab cancels the press, including the prepared destination.
        let friends = app.buttons["nav.friends"].coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        friends.press(forDuration: 0.3, thenDragTo: point(0.5, 0.5))
        XCTAssertTrue(memberEntry.isHittable)
        XCTAssertFalse(app.staticTexts["关注的爱宠"].exists)
        #endif
    }

    func testMemberTabsAndContactPicker() throws {
        try fixtureHome()
        try fixtureLogin("NEUTRAL")
        press("收藏")
        nav("朋友")
        let follow = app.buttons["friend.follow.razor"]
        XCTAssertTrue(follow.waitForExistence(timeout: 8))
        follow.tap()
        let work = app.buttons["member.work.razor"]
        XCTAssertTrue(work.waitForExistence(timeout: 8))
        capture("friends-followed-works")
        work.tap()
        XCTAssertTrue(app.buttons["feed.search.back"].waitForExistence(timeout: 5))
        point(0.18, 0.40).press(forDuration: 0.05, thenDragTo: point(0.81, 0.40))
        XCTAssertTrue(work.waitForExistence(timeout: 6))
        point(0.81, 0.52).press(forDuration: 0.05, thenDragTo: point(0.18, 0.52))
        let owner = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "内测演示认养人")).firstMatch
        XCTAssertTrue(owner.waitForExistence(timeout: 5))
        nav("消息")
        capture("inbox-notifications")
        point(0.81, 0.39).press(forDuration: 0.05, thenDragTo: point(0.18, 0.39))
        XCTAssertTrue(app.buttons["inbox.filter.私信"].wait(for: \.isSelected, toEqual: true, timeout: 5))
        point(0.18, 0.39).press(forDuration: 0.05, thenDragTo: point(0.81, 0.39))
        XCTAssertTrue(app.buttons["inbox.filter.全部"].wait(for: \.isSelected, toEqual: true, timeout: 5))
        let unread = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "notice.unread.")).firstMatch
        XCTAssertTrue(unread.waitForExistence(timeout: 6))
        let timestampID = unread.identifier.replacingOccurrences(of: "notice.unread.", with: "notice.time.")
        unread.tap()
        for theme in ["apricot", "cocoa"] {
            nav("我"); press("设置"); app.buttons["theme." + theme].tap(); press("完成")
            nav("消息")
            let stamp = app.staticTexts[timestampID]
            XCTAssertTrue(stamp.waitForExistence(timeout: 6))
            XCTAssertGreaterThan(try textContrast(XCTUnwrap(stamp.screenshot().image.cgImage)), 4.5,
                                 "Read notification timestamp in " + theme)
            capture("inbox-read-" + theme)
        }
        nav("我"); press("设置"); app.buttons["theme.apricot"].tap(); press("完成"); nav("消息")
        press("发私信")
        let id = try XCTUnwrap(ProcessInfo.processInfo.environment["GH_TRIAL_OWNER_ID"])
        app.buttons["contact." + id].tap()
        XCTAssertTrue(app.buttons["dm.send"].waitForExistence(timeout: 6))
        app.navigationBars.buttons.element(boundBy: 0).tap()
        press("关闭")
        app.buttons["inbox.filter.未读"].tap()
        press("搜索消息")
        enter(app.textFields["inbox.query"], "no-match-xyz")
        XCTAssertTrue(app.staticTexts["没有匹配的消息"].waitForExistence(timeout: 6))
        press("搜索消息")
        nav("我")
        XCTAssertTrue(work.waitForExistence(timeout: 6))
        capture("profile-saved-works")
        point(0.81, 0.39).press(forDuration: 0.05, thenDragTo: point(0.18, 0.39))
        XCTAssertTrue(app.buttons["喜欢"].firstMatch.wait(for: \.isSelected, toEqual: true, timeout: 5))
        point(0.18, 0.39).press(forDuration: 0.05, thenDragTo: point(0.81, 0.39))
        XCTAssertTrue(work.waitForExistence(timeout: 6))
        work.tap()
        XCTAssertTrue(app.buttons["已收藏"].waitForExistence(timeout: 6))
        app.buttons["feed.search.back"].tap()
        XCTAssertTrue(work.waitForExistence(timeout: 6))
        app.buttons["member.stat.认养"].tap()
        XCTAssertTrue(app.staticTexts["还没有认养的爱宠"].waitForExistence(timeout: 6))
        nav("首页")
        press("已收藏"); press("已关注")
        nav("我"); press("退出登录")
    }

    func testSharedAdoptionAndRelease() throws {
        try fixtureHome()
        try fixtureLogin("NEUTRAL")
        nav("我")
        app.buttons["member.stat.认养"].tap()
        let available = app.buttons["member.adopt.painted-1"]
        XCTAssertTrue(available.waitForExistence(timeout: 8))
        available.tap()
        let join = app.buttons["adoption.confirm"]
        XCTAssertTrue(join.waitForExistence(timeout: 6))
        join.tap()
        XCTAssertTrue(app.buttons["adoption.release"].waitForExistence(timeout: 8))
        capture("adoption-confirmed")
        press("关闭")
        let joined = app.buttons["member.adopted.painted-1"]
        XCTAssertTrue(joined.waitForExistence(timeout: 8))
        nav("首页")
        press("我的爱宠")
        XCTAssertTrue(app.buttons["pet.adoption.painted-1"].waitForExistence(timeout: 8))
        tapBadge("已认养")
        let release = app.buttons["adoption.release"]
        XCTAssertTrue(release.waitForExistence(timeout: 6))
        release.tap()
        press("确认取消认养")
        XCTAssertTrue(join.waitForExistence(timeout: 8))
        press("关闭")
        nav("我")
        app.buttons["member.stat.认养"].tap()
        XCTAssertTrue(available.waitForExistence(timeout: 8))
        XCTAssertFalse(joined.exists)
    }

    func testAdopterPrivateConversation() throws {
        try fixtureHome()
        try fixtureLogin("NEUTRAL")
        tapBadge("已认养")
        let owner = app.buttons["adoption.owner"].firstMatch
        XCTAssertTrue(owner.waitForExistence(timeout: 7))
        tapInViewport(owner)
        let start = app.buttons["profile.message"].firstMatch
        XCTAssertTrue(start.waitForExistence(timeout: 6))
        tapInViewport(start)
        let suffix = String(UUID().uuidString.prefix(8))
        let message = "hello-" + suffix.lowercased()
        let reply = "welcome-" + suffix.lowercased()
        func send(_ content: String) {
            let composer = app.textFields["dm.text"].exists ? app.textFields["dm.text"] : app.textViews["dm.text"]
            enter(composer,content)
            XCTAssertEqual(composer.value as? String,content,"The keyboard did not enter the entire isolated test message")
            let button = app.buttons["dm.send"]
            let enabled = NSPredicate(format: "enabled == true")
            XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: enabled, object: button)], timeout: 8), .completed)
            if button.isHittable { button.tap() } else { tapInViewport(button) }
            XCTAssertTrue(app.staticTexts[content].waitForExistence(timeout: 7))
        }
        func reopen() { app.terminate(); app.launch() }
        func openMailbox(_ sender: String) throws {
            let id = try XCTUnwrap(ProcessInfo.processInfo.environment["GH_TRIAL_" + sender + "_ID"])
            nav("消息")
            let row = app.buttons["dm.thread." + id]
            XCTAssertTrue(row.waitForExistence(timeout: 8))
            tapInViewport(row)
        }
        send(message)
        reopen()
        try fixtureHome()
        try fixtureLogin("OWNER")
        try openMailbox("NEUTRAL")
        XCTAssertTrue(app.staticTexts[message].waitForExistence(timeout: 7))
        send(reply)
        reopen()
        try fixtureHome()
        try fixtureLogin("NEUTRAL")
        try openMailbox("OWNER")
        XCTAssertTrue(app.staticTexts[reply].waitForExistence(timeout: 7))
        reopen()
        try fixtureHome()
    }

    func testPhoneInvitationAndPrivateInbox() throws {
        guard let invite = ProcessInfo.processInfo.environment["GH_TRIAL_PHONE_INVITE"] else {
            throw XCTSkip("Requires a separate disposable phone invitation")
        }
        try fixtureHome()
        let first = Int.random(in: 10_000_000...99_999_998)
        let password = "Trial-" + UUID().uuidString.prefix(8) + "7"
        func register(_ number: Int) {
            press("我的爱宠")
            press("注册")
            press("手机号")
            press("显示密码")
            enter(app.textFields["account.identifier"], "139" + String(number))
            enter(app.textFields["account.password"], password)
            enter(app.textFields["account.confirm"], password)
            enter(app.textFields["account.invite"], invite)
            app.buttons["account.submit"].tap()
        }
        register(first)
        XCTAssertTrue(memberEntry.waitForExistence(timeout: 10))
        dismissPasswordSaveOffer()
        nav("消息")
        XCTAssertTrue(app.staticTexts["还没有消息"].waitForExistence(timeout: 8))
        XCTAssertEqual(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "dm.thread.")).count, 0)
        nav("我"); press("退出登录")
        register(first + 1)
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "邀请码无效")).firstMatch.waitForExistence(timeout: 8))
        closeAccountSheet()
        press("我的爱宠")
        press("手机号")
        enter(app.textFields["account.identifier"], "139" + String(first))
        enter(app.secureTextFields["account.password"], password)
        app.buttons["account.submit"].tap()
        XCTAssertTrue(memberEntry.waitForExistence(timeout: 10))
        dismissPasswordSaveOffer()
        nav("我"); press("退出登录")
    }

    // Match the dedicated fixture watermark before registering or interacting.
    private func registerDisposableMember() throws -> (String, String) {
        let env = ProcessInfo.processInfo.environment
        let fixture = try XCTUnwrap(env["GH_TRIAL_FIXTURE"])
        let invite = try XCTUnwrap(env["GH_TRIAL_INVITE"])
        _ = try XCTUnwrap(UUID(uuidString: fixture))
        try fixtureHome()
        let email = "qa+" + UUID().uuidString.prefix(10).lowercased() + "@example.invalid"
        let password = "Test-" + UUID().uuidString.prefix(9) + "3"
        press("我的爱宠")
        press("注册")
        XCTAssertFalse(app.buttons["account.submit"].isEnabled)
        enter(app.textFields["account.identifier"],email)
        let show = app.buttons["显示密码"].firstMatch
        if show.exists { show.tap() }
        func passwordEntry(_ id: String) -> XCUIElement {
            let visible = app.textFields[id].firstMatch
            return visible.exists ? visible : app.secureTextFields[id].firstMatch
        }
        enter(passwordEntry("account.password"),password)
        if passwordEntry("account.confirm").exists { enter(passwordEntry("account.confirm"),password) }
        enter(app.textFields["account.invite"],invite)
        let submit = app.buttons["account.submit"]
        XCTAssertTrue(submit.isEnabled)
        submit.tap()
        XCTAssertTrue(memberEntry.waitForExistence(timeout: 10))
        dismissPasswordSaveOffer()
        return (email, password)
    }

    private func expectValue(_ item: XCUIElement, _ expected: String) {
        let changed = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "exists == true AND value == %@", expected), object: item)
        XCTAssertEqual(XCTWaiter.wait(for: [changed], timeout: 10), .completed, expected)
    }

    func testAccountSettings() throws {
        let port = try XCTUnwrap(UInt16(ProcessInfo.processInfo.environment["GH_TRIAL_LOCAL_PORT"] ?? ""))
        XCTAssertGreaterThanOrEqual(port, 1024)
        let (email, password) = try registerDisposableMember()
        let nickname = "Maple" + UUID().uuidString.prefix(6)
        let replacement = "Fixture8-" + UUID().uuidString.prefix(8)
        let profileAvatar = app.buttons["profile.avatar"]
        let settingsAvatar = app.buttons["settings.avatar"]
        let preview = app.descendants(matching: .any)["avatar.preview"].firstMatch
        let avatarSave = app.buttons["avatar.save"]
        let signOut = app.buttons["退出登录"]
        let liveSettings = app.buttons["settings.live"]
        let activity = app.switches["settings.live.activity"].firstMatch
        func checkSignOut() {
            XCTAssertTrue(signOut.waitForExistence(timeout: 6))
            XCTAssertTrue(signOut.wait(for: \.isHittable, toEqual: true, timeout: 5))
            XCTAssertTrue(app.frame.contains(signOut.frame), "Sign out should not require scrolling")
        }
        func backToSettings() {
            app.navigationBars.buttons.firstMatch.tap()
            XCTAssertTrue(liveSettings.waitForExistence(timeout: 6))
            checkSignOut()
        }
        nav("我")
        expectValue(profileAvatar, "默认头像")
        tapInViewport(profileAvatar)
        expectValue(preview, "默认头像")
        XCTAssertTrue(app.buttons["avatar.photo"].exists)
        tapInViewport(app.buttons["avatar.preset.cat"])
        expectValue(preview, "猫咪")
        capture("account-avatar-picker")
        tapInViewport(avatarSave)
        expectValue(profileAvatar, "猫咪")
        capture("account-avatar-profile")
        press("设置")
        expectValue(settingsAvatar, "猫咪")
        checkSignOut()
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", email)).firstMatch.exists)
        capture("account-settings")
        liveSettings.tap()
        expectValue(activity, "1")
        // In a Form the switch's accessibility frame includes its label.
        activity.coordinate(withNormalizedOffset: CGVector(dx: 0.92, dy: 0.5)).tap()
        expectValue(activity, "0")
        backToSettings()
        liveSettings.tap()
        expectValue(activity, "0")
        capture("account-live-preferences")
        activity.coordinate(withNormalizedOffset: CGVector(dx: 0.92, dy: 0.5)).tap()
        expectValue(activity, "1")
        backToSettings()
        press("修改昵称")
        press("清空昵称")
        let save = app.buttons["settings.save"]
        XCTAssertFalse(save.isEnabled)
        enter(app.textFields["settings.nickname"], nickname)
        save.tap()
        XCTAssertTrue(app.staticTexts["昵称已更新"].waitForExistence(timeout: 8))
        checkSignOut()
        press("修改密码")
        XCTAssertTrue(app.secureTextFields["settings.current"].waitForExistence(timeout: 5))
        press("显示密码")
        enter(app.textFields["settings.current"], password)
        enter(app.textFields["settings.new"], replacement)
        XCTAssertFalse(save.isEnabled)
        enter(app.textFields["settings.confirm"], replacement)
        save.tap()
        XCTAssertTrue(app.staticTexts["密码已更新，其他设备已退出登录"].waitForExistence(timeout: 8))
        checkSignOut()
        press("退出登录")
        XCTAssertTrue(guestEntry.waitForExistence(timeout: 8))
        tapInViewport(guestEntry)
        enter(app.textFields["account.identifier"],email)
        enter(app.secureTextFields["account.password"],replacement)
        app.buttons["account.submit"].tap()
        XCTAssertTrue(memberEntry.waitForExistence(timeout: 10))
        dismissPasswordSaveOffer()
        nav("我")
        XCTAssertTrue(app.staticTexts[nickname].waitForExistence(timeout: 6))
        expectValue(profileAvatar, "猫咪")
        press("设置")
        expectValue(settingsAvatar, "猫咪")
        checkSignOut()
        tapInViewport(settingsAvatar)
        expectValue(preview, "猫咪")
        app.buttons["avatar.default"].tap()
        expectValue(preview, "默认头像")
        tapInViewport(avatarSave)
        expectValue(settingsAvatar, "默认头像")
        checkSignOut()
        press("完成")
        expectValue(profileAvatar, "默认头像")
        capture("account-avatar-restored")
        press("退出登录")
        XCTAssertTrue(guestEntry.waitForExistence(timeout: 8))
    }

    // Only for a disposable simulator with a seeded sample in Photos.
    // The normal suite cannot open the picker without the opt-in fixture.
    func testPhotoAvatar() async throws {
        #if targetEnvironment(simulator)
        let env = ProcessInfo.processInfo.environment
        guard let port = UInt16(env["GH_TRIAL_LOCAL_PORT"] ?? ""), port >= 1024,
              let fixture = env["GH_TRIAL_FIXTURE"], UUID(uuidString: fixture) != nil,
              Bundle(for: Self.self).object(forInfoDictionaryKey: "AppUnderTest") as? String == "org.growinghome.ios"
        else { throw XCTSkip("Requires a dedicated simulator and local photo fixture") }
        let url = try XCTUnwrap(URL(string: "http://127.0.0.1:\(port)/trial-check/\(fixture)/avatar-check"))
        struct Counts: Decodable { let saves, reads: Int }
        func counts(allowSkip: Bool = false) async throws -> Counts {
            let (data, response) = try await URLSession.shared.data(from: url)
            let http = try XCTUnwrap(response as? HTTPURLResponse)
            if allowSkip && http.statusCode == 404 { throw XCTSkip("Requires --photo-avatar") }
            XCTAssertEqual(http.statusCode, 200)
            XCTAssertEqual(http.value(forHTTPHeaderField: "X-Trial-Fixture"), fixture)
            return try JSONDecoder().decode(Counts.self, from: data)
        }
        let initial = try await counts(allowSkip: true)
        try fixtureHome()
        try fixtureLogin("NEUTRAL")
        nav("我")
        let profile = app.buttons["profile.avatar"]
        let preview = app.images["avatar.preview"]
        let save = app.buttons["avatar.save"]
        tapInViewport(profile)
        tapInViewport(app.buttons["avatar.photo"])
        // iOS 26 exposes the remote Photos grid as one non-hittable full-screen
        // cell. On the seeded simulator the middle tile is visible here with
        // and without the first-use privacy notice.
        let grid = app.collectionViews.cells.firstMatch
        guard grid.waitForExistence(timeout: 10) else { return XCTFail("Missing Photos picker") }
        let tile = app.collectionViews.cells.allElementsBoundByIndex.first {
            let rect = $0.frame
            return rect.width > 60 && rect.width < app.frame.width / 2 &&
                abs(rect.height - rect.width) < 4 && $0.isHittable
        }
        if let tile { tile.tap() }
        else { point(0.5, 0.39).tap() }
        expectValue(preview, "自定义照片")
        let zoom = app.sliders["avatar.zoom"]
        guard zoom.waitForExistence(timeout: 5) else { return XCTFail("Missing crop control") }
        let originalZoom = zoom.value as? String
        zoom.adjust(toNormalizedSliderPosition: 0.45)
        XCTAssertNotEqual(zoom.value as? String, originalZoom)
        preview.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).press(
            forDuration: 0.1, thenDragTo: preview.coordinate(withNormalizedOffset: CGVector(dx: 0.38, dy: 0.6)))
        capture("account-avatar-crop")
        tapInViewport(save)
        expectValue(profile, "自定义照片")
        press("退出登录")
        XCTAssertTrue(guestEntry.waitForExistence(timeout: 8))
        app.terminate()
        let afterSave = try await counts()
        XCTAssertEqual(afterSave.saves, initial.saves + 1)
        app.launch()
        try fixtureHome()
        try fixtureLogin("NEUTRAL")
        nav("我")
        expectValue(profile, "自定义照片")
        // Re-authentication in a fresh process must actually fetch a JPEG,
        // even if the UI already knows which kind of avatar is selected.
        var reloaded = try await counts()
        for _ in 0..<40 where reloaded.reads <= afterSave.reads {
            try await Task.sleep(for: .milliseconds(250))
            reloaded = try await counts()
        }
        XCTAssertGreaterThan(reloaded.reads, afterSave.reads)
        capture("account-avatar-reloaded")
        tapInViewport(profile)
        app.buttons["avatar.default"].tap()
        expectValue(preview, "默认头像")
        tapInViewport(save)
        expectValue(profile, "默认头像")
        let restored = try await counts()
        XCTAssertEqual(restored.saves, afterSave.saves + 1)
        press("退出登录")
        XCTAssertTrue(guestEntry.waitForExistence(timeout: 8))
        #else
        throw XCTSkip("Photo picker acceptance uses only seeded simulators")
        #endif
    }

    func testInvitedMemberJourney() throws {
        let (email, password) = try registerDisposableMember()
        press("关注"); press("点赞"); press("收藏")
        nav("朋友")
        let friend = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "栗子")).firstMatch
        XCTAssertTrue(friend.waitForExistence(timeout: 7)); friend.tap()
        XCTAssertTrue(app.buttons["keeper.open.razor"].waitForExistence(timeout: 7))
        nav("朋友")
        press("搜索爱宠")
        enter(app.textFields["pet.search.input"], "栗子")
        let result = app.buttons["search.pet.razor"]
        XCTAssertTrue(result.waitForExistence(timeout: 7)); result.tap()
        XCTAssertTrue(app.buttons["keeper.open.razor"].waitForExistence(timeout: 7))
        app.buttons["feed.search.back"].tap()
        XCTAssertTrue(app.buttons["搜索爱宠"].waitForExistence(timeout: 7))
        nav("消息")
        let receipt = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "已关注栗子")).firstMatch
        XCTAssertTrue(receipt.waitForExistence(timeout: 7))
        receipt.tap()
        nav("我")
        XCTAssertTrue(friend.waitForExistence(timeout: 7))
        capture("06-collection")
        friend.tap()
        press("已收藏")
        press("已点赞")
        press("已关注")
        nav("我")
        XCTAssertTrue(app.staticTexts["暂无收藏"].waitForExistence(timeout: 6))
        press("退出登录")
        press("我的爱宠")
        enter(app.textFields["account.identifier"],email)
        enter(app.secureTextFields["account.password"],password)
        app.buttons["account.submit"].tap()
        XCTAssertTrue(memberEntry.waitForExistence(timeout: 8))
        app.terminate()
        app.launch()
        XCTAssertTrue(memberEntry.waitForExistence(timeout: 10))
        nav("我");press("退出登录")
        XCTAssertTrue(guestEntry.waitForExistence(timeout: 8))
    }
}
