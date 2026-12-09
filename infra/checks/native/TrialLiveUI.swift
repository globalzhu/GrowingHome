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
    XCTAssertTrue(guestEntry.waitForExistence(timeout: 3))
    app.terminate()
    app.launchEnvironment.removeValue(forKey: "GH_TRIAL_DELAY")
    app.launch()
    XCTAssertTrue(guestEntry.waitForExistence(timeout: 5))
    press("消息")
    XCTAssertTrue(app.buttons["account.submit"].waitForExistence(timeout: 5))
  }

  func testSearchAndReturnToFeed() throws {
    try fixtureHome()
    let search = app.buttons["feed.search"]
    search.tap()
    XCTAssertTrue(app.buttons["account.submit"].waitForExistence(timeout: 6))
    closeAccountSheet()
    XCTAssertTrue(search.waitForExistence(timeout: 6))
    app.collectionViews["pet.feed.pager"].swipeUp()
    XCTAssertTrue(app.buttons["pet.adoption.painted-1"].waitForExistence(timeout: 6))
    search.tap()
    let env = ProcessInfo.processInfo.environment
    let email = try XCTUnwrap(env["GH_TRIAL_NEUTRAL_EMAIL"])
    XCTAssertTrue(email.hasSuffix("@example.invalid"))
    enter(app.textFields["account.identifier"], email)
    enter(app.secureTextFields["account.password"], try XCTUnwrap(env["GH_TRIAL_NEUTRAL_PASSWORD"]))
    app.buttons["account.submit"].tap()
    dismissPasswordSaveOffer()
    let input = app.textFields["pet.search.input"]
    XCTAssertTrue(input.waitForExistence(timeout: 10))
    enter(input, "not-a-pet")
    XCTAssertTrue(app.staticTexts["没有找到相关结果"].waitForExistence(timeout: 5))
    app.buttons["清除搜索"].tap()
    XCTAssertTrue(app.buttons["search.pet.razor"].waitForExistence(timeout: 5))
    enter(input, "pc")
    let result = app.buttons["search.work.razor"]
    XCTAssertTrue(result.waitForExistence(timeout: 5))
    capture("published-work-search")
    result.tap()
    XCTAssertTrue(app.buttons["pet.adoption.razor"].waitForExistence(timeout: 6))
    app.buttons["feed.search.back"].tap()
    XCTAssertTrue(app.buttons["pet.adoption.painted-1"].waitForExistence(timeout: 6))
    search.tap()
    app.buttons["search.pet.razor"].tap()
    XCTAssertTrue(app.buttons["pet.adoption.razor"].waitForExistence(timeout: 6))
  }

  func testPublicAppearanceKeepsPlayerAndPreference() throws {
    app.terminate()
    app.launchArguments.append("-inspectThemePlayback")
    app.launch()
    XCTAssertTrue(app.buttons["feed.discover"].waitForExistence(timeout: 10))
    let member = memberEntry.exists
    var initial = "apricot"
    if member {
      nav("我")
      let keys = ["apricot", "cocoa", "system"]
      initial = try XCTUnwrap(keys.first { app.buttons["theme." + $0].isSelected })
      nav("首页")
    }
    let playing = app.staticTexts["media.status.razor"]
    let ready = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value BEGINSWITH %@", "画面就绪 "), object: playing)
    XCTAssertEqual(XCTWaiter.wait(for: [ready], timeout: 15), .completed)
    let item = try XCTUnwrap(playing.value as? String)
    func choose(_ title: String) {
      app.buttons["nav.home"].press(forDuration: 0.7)
      let option = app.buttons[title].firstMatch
      XCTAssertTrue(option.waitForExistence(timeout: 5))
      option.tap()
      XCTAssertTrue(playing.waitForExistence(timeout: 5))
      XCTAssertEqual(playing.value as? String, item)
    }
    choose("夜棕")
    capture("cocoa-feed")
    choose("暖杏")
    capture("apricot-feed")
    guard member else { return }
    nav("我")
    XCTAssertTrue(app.buttons["theme.apricot"].isSelected)
    app.buttons["theme.system"].tap()
    XCTAssertTrue(app.buttons["theme.system"].isSelected)
    app.terminate()
    app.launch()
    XCTAssertTrue(memberEntry.waitForExistence(timeout: 10))
    nav("我")
    XCTAssertTrue(app.buttons["theme.system"].isSelected)
    app.buttons["theme." + initial].tap()
    nav("首页")
  }

  // Measure native release through settling; XCTest gesture execution includes its own idle waits.
  func testPublicPageSnapLatency() {
    XCTAssertTrue(app.buttons["pet.adoption.razor"].waitForExistence(timeout: 12))
    let lower = app.coordinate(withNormalizedOffset: .init(dx: 0.40, dy: 0.66))
    let upper = app.coordinate(withNormalizedOffset: .init(dx: 0.40, dy: 0.49))
    let options = XCTMeasureOptions()
    options.iterationCount = 3
    measure(metrics: [XCTOSSignpostMetric(subsystem: "org.growinghome.trial",
      category: "PointsOfInterest", name: "FeedPageSnap")], options: options) {
      lower.press(forDuration: 0.05, thenDragTo: upper, withVelocity: .fast, thenHoldForDuration: 0)
      XCTAssertTrue(app.buttons["pet.adoption.painted-1"].waitForExistence(timeout: 5))
      upper.press(forDuration: 0.05, thenDragTo: lower, withVelocity: .fast, thenHoldForDuration: 0)
      XCTAssertTrue(app.buttons["pet.adoption.razor"].waitForExistence(timeout: 5))
    }
  }

  func testPublicTwoFeedTabs() throws {
    let discover = app.buttons["feed.discover"], mine = app.buttons["feed.mine"]
    XCTAssertTrue(discover.waitForExistence(timeout: 12))
    XCTAssertTrue(discover.isSelected)
    let guest = guestEntry.exists
    mine.tap()
    if guest {
      XCTAssertTrue(app.buttons["account.submit"].waitForExistence(timeout: 8))
      closeAccountSheet()
      XCTAssertTrue(discover.isSelected)
    } else {
      XCTAssertTrue(mine.isSelected)
      discover.tap()
      XCTAssertTrue(discover.isSelected)
      nav("朋友")
      press("搜索爱宠")
      XCTAssertTrue(app.textFields["pet.search.input"].waitForExistence(timeout: 6))
      press("关闭")
      press("关注爱宠")
      XCTAssertTrue(app.navigationBars["关注爱宠"].waitForExistence(timeout: 6))
      press("关闭")
      nav("首页")
    }
    XCTAssertTrue(discover.isHittable)
  }

  // Read-only gestures through the public feed. The first three editorial cards
  // exercise video, a horizontally paged album, and a live preview.
  func testPublicFeedPagingGestures() throws {
    func at(_ x: CGFloat, _ y: CGFloat) -> XCUICoordinate {
      app.coordinate(withNormalizedOffset: CGVector(dx: x, dy: y))
    }
    func expect(_ id: String, file: StaticString = #filePath, line: UInt = #line) {
      let avatar = app.buttons["pet.adoption." + id]
      XCTAssertTrue(avatar.waitForExistence(timeout: 8), id, file: file, line: line)
      XCTAssertTrue(avatar.isHittable, id, file: file, line: line)
    }
    XCTAssertTrue(app.buttons["feed.discover"].waitForExistence(timeout: 8))
    XCTAssertTrue(app.buttons["feed.mine"].isHittable)
    XCTAssertLessThan(app.buttons["feed.discover"].frame.midX, app.buttons["feed.mine"].frame.midX)
    for label in ["主页","登录 / 注册","菜单","直播","图文"] { XCTAssertFalse(app.buttons[label].exists) }
    expect("razor")
    let page = app.collectionViews["pet.feed.pager"]
    XCTAssertEqual(page.frame.maxY, app.frame.maxY, accuracy: 2, "影像应延伸到屏幕底边")
    XCTAssertLessThan(app.buttons["展开文案"].frame.maxY, app.buttons["nav.home"].frame.minY)
    capture("two-tab-feed")
    // Hold at release so this first drag has distance and negligible velocity.
    at(0.40, 0.59).press(forDuration: 0.08, thenDragTo: at(0.40, 0.49),
                          withVelocity: .slow, thenHoldForDuration: 0.4)
    expect("razor")
    // Start on the action column; dragging over a button must still turn the page.
    at(0.92, 0.60).press(forDuration: 0.08, thenDragTo: at(0.92, 0.20),
                          withVelocity: .slow, thenHoldForDuration: 0.3)
    expect("painted-1")
    at(0.81, 0.44).press(forDuration: 0.08, thenDragTo: at(0.15, 0.44))
    XCTAssertTrue(app.staticTexts["2 / 2 · 图文"].waitForExistence(timeout: 5))
    expect("painted-1")
    let feed = app.collectionViews["pet.feed.pager"]
    feed.swipeUp(velocity: .fast)
    expect("painted-2")
    feed.swipeUp(velocity: .fast)
    expect("painted-3")
    feed.swipeDown(velocity: .fast)
    expect("painted-2")
    feed.swipeDown(velocity: .fast)
    expect("painted-1")
  }

  func testPublicSlowReleaseBoundary() throws {
    func drag(_ from: CGFloat, _ to: CGFloat) {
      let a = app.coordinate(withNormalizedOffset: CGVector(dx: 0.40, dy: from))
      let b = app.coordinate(withNormalizedOffset: CGVector(dx: 0.40, dy: to))
      a.press(forDuration: 0.08, thenDragTo: b, withVelocity: .slow, thenHoldForDuration: 0.35)
    }
    func visible(_ pet: String) -> Bool {
      let avatar = app.buttons["pet.adoption." + pet]
      return avatar.waitForExistence(timeout: 6) && avatar.isHittable
    }
    XCTAssertTrue(visible("razor"))
    drag(0.67, 0.49)
    XCTAssertTrue(visible("razor"))
    drag(0.67, 0.43)
    XCTAssertTrue(visible("painted-1"))
    drag(0.43, 0.67)
    XCTAssertTrue(visible("razor"))
  }

  func testPublicShortFlickAndFirstPageEdge() throws {
    let feed = app.collectionViews["pet.feed.pager"]
    let first = app.buttons["pet.adoption.razor"]
    XCTAssertTrue(first.waitForExistence(timeout: 12))
    let lower = app.coordinate(withNormalizedOffset: CGVector(dx: 0.40, dy: 0.66))
    let upper = app.coordinate(withNormalizedOffset: CGVector(dx: 0.40, dy: 0.49))
    lower.press(forDuration: 0.05, thenDragTo: upper, withVelocity: .fast, thenHoldForDuration: 0)
    XCTAssertTrue(app.buttons["pet.adoption.painted-1"].waitForExistence(timeout: 5))
    upper.press(forDuration: 0.05, thenDragTo: lower, withVelocity: .fast, thenHoldForDuration: 0)
    XCTAssertTrue(first.waitForExistence(timeout: 5))
    feed.swipeDown()
    XCTAssertTrue(first.isHittable)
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
    XCTAssertTrue(guestEntry.waitForExistence(timeout: 8))
  }
  func testSeparateInboxAndSingleUseInvitation() throws {
    try fixtureHome()
    let invite = try XCTUnwrap(ProcessInfo.processInfo.environment["GH_TRIAL_INVITE"])
    let password = "Trial-" + UUID().uuidString.prefix(8) + "7"
    let number = Int.random(in: 10_000_000...99_999_998)
    func submitFreshAccount(_ local: Int) {
      press("我的爱宠")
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
    XCTAssertTrue(memberEntry.waitForExistence(timeout: 10))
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
    press("我的爱宠")
    press("手机号")
    enter(app.textFields["account.identifier"], "139" + String(number))
    enter(app.secureTextFields["account.password"], password)
    press("account.submit")
    XCTAssertTrue(memberEntry.waitForExistence(timeout: 10))
    dismissPasswordSaveOffer()
    press("我")
    press("退出登录")
    XCTAssertTrue(guestEntry.waitForExistence(timeout: 5))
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
    func visible(_ pet: String) -> Bool {
      let avatar = app.buttons["pet.adoption." + pet]
      return avatar.exists && avatar.isHittable
    }
    for _ in 0..<(ids.count + 3) {
      if visible(id) { return }
      guard let current = ids.firstIndex(where: visible) else {
        Thread.sleep(forTimeInterval: 0.25)
        continue
      }
      let feed = app.collectionViews["pet.feed.pager"]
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
