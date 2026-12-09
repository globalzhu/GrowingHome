// Appended to the shared Acceptance test source by infra/checks/trial-live-ui.
extension Acceptance {
  func testLogoutWhileRevocationIsDelayed() throws {
    try fixtureHome()
    app.terminate()
    app.launchEnvironment["GH_TRIAL_DELAY"] = "logout"
    app.launch()
    try fixtureLogin("NEUTRAL")
    press("我")
    press("退出登录")
    XCTAssertTrue(app.buttons["登录 / 注册"].waitForExistence(timeout: 3))
    app.terminate()
    app.launchEnvironment.removeValue(forKey: "GH_TRIAL_DELAY")
    app.launch()
    XCTAssertTrue(app.buttons["登录 / 注册"].waitForExistence(timeout: 5))
    press("消息")
    XCTAssertTrue(app.buttons["account.submit"].waitForExistence(timeout: 5))
  }

  func testDeliberateVerticalDragPagesOnce() throws {
    try fixtureHome()
    let lower = app.coordinate(withNormalizedOffset: CGVector(dx: 0.35, dy: 0.68))
    let upper = app.coordinate(withNormalizedOffset: CGVector(dx: 0.35, dy: 0.24))
    lower.press(forDuration: 0.08, thenDragTo: upper)
    XCTAssertTrue(app.buttons["pet.adoption.painted-1"].waitForExistence(timeout: 4))
    upper.press(forDuration: 0.08, thenDragTo: lower)
    XCTAssertTrue(app.buttons["pet.adoption.razor"].waitForExistence(timeout: 4))
  }

  func testLiveDemoReceiptAndQuota() throws {
    try fixtureHome()
    try fixtureLogin("OWNER")
    press("直播间")
    XCTAssertTrue(app.staticTexts["尚未开播"].waitForExistence(timeout: 5))
    let deviceAction = app.buttons["现场设备 · 未开播"].firstMatch
    XCTAssertTrue(deviceAction.exists)
    XCTAssertFalse(deviceAction.isEnabled)
    press("演示喂食")
    XCTAssertTrue(app.staticTexts["演示回执已送达消息页"].firstMatch.waitForExistence(timeout: 10))
    press("演示喂食")
    XCTAssertTrue(app.staticTexts["今日演示次数已用完"].firstMatch.waitForExistence(timeout: 10))
    capture("live-demo-quota")
    press("返回")
    press("消息")
    let receipts = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "喂食演示回执（未执行硬件命令）"))
    XCTAssertTrue(receipts.firstMatch.waitForExistence(timeout: 8))
    XCTAssertEqual(receipts.count, 1)
    capture("live-receipt-inbox")
    press("我")
    press("退出登录")
    XCTAssertTrue(app.buttons["登录 / 注册"].waitForExistence(timeout: 8))
  }
  func testSeparateInboxAndSingleUseInvitation() throws {
    try fixtureHome()
    let invite = try XCTUnwrap(ProcessInfo.processInfo.environment["GH_TRIAL_INVITE"])
    let password = "Trial-" + UUID().uuidString.prefix(8) + "7"
    let number = Int.random(in: 10_000_000...99_999_998)
    func submitFreshAccount(_ local: Int) {
      press("登录 / 注册")
      press("注册")
      press("手机号")
      press("account.togglePassword")
      enter(app.textFields["account.identifier"], "139" + String(local))
      enter(app.textFields["account.password"], password)
      enter(app.textFields["account.confirm"], password)
      enter(app.textFields["account.invite"], invite)
      press("account.submit")
    }
    submitFreshAccount(number)
    XCTAssertTrue(app.buttons["我的主页"].waitForExistence(timeout: 10))
    dismissPasswordSaveOffer()
    press("消息")
    XCTAssertTrue(app.staticTexts["还没有消息"].waitForExistence(timeout: 8))
    let foreign = app.buttons.matching(
      NSPredicate(format: "identifier BEGINSWITH %@", "dm.thread."))
    XCTAssertEqual(foreign.count, 0)
    press("我")
    press("退出登录")
    submitFreshAccount(number + 1)
    XCTAssertTrue(
      app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "邀请码无效")).firstMatch
        .waitForExistence(timeout: 8))
    press("关闭")
    press("登录 / 注册")
    press("手机号")
    enter(app.textFields["account.identifier"], "139" + String(number))
    enter(app.secureTextFields["account.password"], password)
    press("account.submit")
    XCTAssertTrue(app.buttons["我的主页"].waitForExistence(timeout: 10))
    dismissPasswordSaveOffer()
    press("我")
    press("退出登录")
    XCTAssertTrue(app.buttons["登录 / 注册"].waitForExistence(timeout: 5))
    press("消息")
    XCTAssertTrue(app.buttons["account.submit"].waitForExistence(timeout: 5))
    press("关闭")
  }
  func showFeedPet(
    _ id: String, in ids: [String], file: StaticString = #filePath, line: UInt = #line
  ) {
    guard let target = ids.firstIndex(of: id) else {
      XCTFail("Unknown pet", file: file, line: line)
      return
    }
    for _ in 0..<(ids.count + 3) {
      if app.buttons["pet.adoption." + id].exists { return }
      guard let current = ids.firstIndex(where: { app.buttons["pet.adoption." + $0].exists }) else {
        Thread.sleep(forTimeInterval: 0.25)
        continue
      }
      let feed = app.scrollViews.firstMatch
      if current < target {
        feed.swipeUp()
      } else {
        feed.swipeDown()
      }
      let changed = XCTNSPredicateExpectation(
        predicate: NSPredicate(format: "exists == false"),
        object: app.buttons["pet.adoption." + ids[current]])
      _ = XCTWaiter.wait(for: [changed], timeout: 2)
    }
    XCTFail("The visible feed did not reach " + id, file: file, line: line)
  }
  func testRemoteFirstFrame() throws {
    try fixtureHome()
    let ids = ["razor", "painted-1", "painted-2", "painted-3", "guppy"]
    measureRemoteFirstFrame("painted-3", previous: "painted-2", order: ids)
  }
  func measureRemoteFirstFrame(_ id: String, previous: String, order ids: [String]) {
    showFeedPet(previous, in: ids)
    let status = app.staticTexts["media.status." + id].firstMatch
    let options = XCTMeasureOptions()
    options.iterationCount = 3
    options.invocationOptions = [.manuallyStart, .manuallyStop]
    let firstFrame = XCTOSSignpostMetric(
      subsystem: "org.growinghome.trial", category: "PointsOfInterest", name: "VideoFirstFrame")
    measure(metrics: [firstFrame], options: options) {
      startMeasuring()
      showFeedPet(id, in: ids)
      let remote = NSPredicate(format: "value == %@ AND label CONTAINS %@", "画面就绪", "爱宠影像")
      XCTAssertEqual(
        XCTWaiter.wait(
          for: [XCTNSPredicateExpectation(predicate: remote, object: status)], timeout: 8),
        .completed)
      stopMeasuring()
      showFeedPet(previous, in: ids)
    }
  }
}
