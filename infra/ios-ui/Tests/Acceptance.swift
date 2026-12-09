import XCTest

@MainActor final class Acceptance: XCTestCase {
    private var app: XCUIApplication!

    override func setUpWithError() throws {
        continueAfterFailure = false
        let id = try XCTUnwrap(Bundle(for: Self.self).object(forInfoDictionaryKey: "AppUnderTest") as? String)
        app = XCUIApplication(bundleIdentifier: id)
        app.launchArguments += ["-AppleLanguages", "(zh-Hans)", "-AppleLocale", "zh_CN"]
        if let fixture = ProcessInfo.processInfo.environment["GH_TRIAL_FIXTURE"] {
            _ = try XCTUnwrap(UUID(uuidString: fixture), "Invalid fixture ID")
            app.launchEnvironment["GH_TRIAL_FIXTURE"] = fixture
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
        let account = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "登录")).firstMatch
        if !account.waitForExistence(timeout: 2) {
            let newProfile = app.buttons["我的主页"].firstMatch
            let profile = newProfile.exists ? newProfile : app.buttons["我的"].firstMatch
            XCTAssertTrue(profile.waitForExistence(timeout: 4))
            profile.tap()
            XCTAssertTrue(app.buttons["退出登录"].waitForExistence(timeout: 5))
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
            XCTAssertTrue(app.staticTexts["栗子"].waitForExistence(timeout: 12))
            // Remain on the same video until rendered; a navigation cancellation is not a valid sample.
            Thread.sleep(forTimeInterval: 3)
        }
    }

    func testSwipeMemoryAndHitches() {
        XCTAssertTrue(app.staticTexts["栗子"].waitForExistence(timeout: 12))
        let options = XCTMeasureOptions()
        options.iterationCount = 3
        measure(metrics: [XCTMemoryMetric(application: app), XCTOSSignpostMetric.scrollingAndDecelerationMetric], options: options) {
            let scroll = app.scrollViews.firstMatch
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
        let button = qr(label)
        XCTAssertTrue(button.waitForExistence(timeout: 7), "Missing button: \(label)", file: file, line: line)
        button.tap()
    }
    private func enter(_ element: XCUIElement, _ text: String) {
        XCTAssertTrue(element.waitForExistence(timeout: 7))
        element.tap()
        element.typeText(text)
        let done = app.toolbars.buttons["完成"].firstMatch
        if done.exists && done.isHittable { done.tap() }
    }
    private func closeAccountSheet() {
        let close = app.buttons["关闭"].firstMatch
        if close.exists { close.tap() }
    }
    private func nav(_ label: String) { press(label) }

    func testTabsAndFormats() {
        XCTAssertTrue(app.buttons["遇见"].waitForExistence(timeout: 8))
        for label in ["朋友","消息","我","首页"] { nav(label) }
        let feed = app.scrollViews.firstMatch
        XCTAssertTrue(app.staticTexts["栗子"].waitForExistence(timeout: 12))
        capture("03-video")
        feed.swipeUp()
        XCTAssertTrue(app.staticTexts["1 / 2 · 图文"].waitForExistence(timeout: 6))
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.78,dy: 0.42))
            .press(forDuration: 0.08, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.16,dy: 0.42)))
        XCTAssertTrue(app.staticTexts["2 / 2 · 图文"].waitForExistence(timeout: 6))
        capture("04-album-page-2")
        feed.swipeUp()
        press("进入直播间 · 未开播")
        XCTAssertTrue(app.staticTexts["尚未开播"].waitForExistence(timeout: 5))
        capture("05-live-offline")
        press("返回")
    }

    // Requires a disposable ECS database and an invitation issued by it.
    // Match the dedicated fixture watermark BEFORE entering credentials or sending a mutation.
    func testInvitedMemberJourney() throws {
        let env = ProcessInfo.processInfo.environment
        let fixture = try XCTUnwrap(env["GH_TRIAL_FIXTURE"])
        let invite = try XCTUnwrap(env["GH_TRIAL_INVITE"])
        _ = try XCTUnwrap(UUID(uuidString: fixture))
        let marker = "验收夹具-" + fixture.lowercased().prefix(8)
        XCTAssertTrue(app.staticTexts[marker].waitForExistence(timeout: 12), "Cannot confirm the isolated backend")
        let email = "qa+" + UUID().uuidString.prefix(10).lowercased() + "@example.invalid"
        let password = "Test-" + UUID().uuidString.prefix(9) + "3"
        press("登录 / 注册")
        press("注册")
        XCTAssertFalse(app.buttons["account.submit"].isEnabled)
        enter(app.textFields["account.identifier"],email)
        enter(app.secureTextFields["account.password"],password)
        enter(app.secureTextFields["account.confirm"],password)
        enter(app.textFields["account.invite"],invite)
        let submit = app.buttons["account.submit"]
        XCTAssertTrue(submit.isEnabled)
        submit.tap()
        XCTAssertTrue(app.buttons["我的主页"].waitForExistence(timeout: 10))
        press("关注"); press("点赞"); press("收藏")
        nav("朋友")
        let friend = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "栗子")).firstMatch
        XCTAssertTrue(friend.waitForExistence(timeout: 7)); friend.tap()
        press("返回")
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
        press("登录 / 注册")
        enter(app.textFields["account.identifier"],email)
        enter(app.secureTextFields["account.password"],password)
        app.buttons["account.submit"].tap()
        XCTAssertTrue(app.buttons["我的主页"].waitForExistence(timeout: 8))
        app.terminate()
        app.launch()
        XCTAssertTrue(app.buttons["我的主页"].waitForExistence(timeout: 10))
        nav("我");press("退出登录")
        XCTAssertTrue(app.buttons["登录 / 注册"].waitForExistence(timeout: 8))
    }
}
