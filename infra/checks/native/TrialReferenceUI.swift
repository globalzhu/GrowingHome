// Validate interactive landmarks against the supplied portrait reference.
extension Acceptance {
  func testReferenceFeedLayout() throws {
    try fixtureHome()
    let viewport = app.frame
    var coordinates: [String: [CGFloat]] = [:]
    func landmark(
      _ key: String, _ element: XCUIElement, _ x: CGFloat, _ y: CGFloat, tolerance: CGFloat = 0.035
    ) {
      XCTAssertTrue(element.waitForExistence(timeout: 5), key)
      let rect = element.frame
      let point = [
        (rect.midX - viewport.minX) / viewport.width, (rect.midY - viewport.minY) / viewport.height,
      ]
      coordinates[key] = point
      XCTAssertEqual(point[0], x, accuracy: tolerance, key + " x")
      XCTAssertEqual(point[1], y, accuracy: tolerance, key + " y")
    }
    landmark("menu", app.buttons["菜单"].firstMatch, 0.06, 0.077)
    let searchButton = app.buttons["搜索爱宠"].firstMatch
    landmark("search", searchButton, 0.93, 0.077)
    XCTAssertGreaterThanOrEqual(searchButton.frame.width, 40)
    XCTAssertGreaterThanOrEqual(searchButton.frame.height, 44)
    landmark("avatar", app.buttons["pet.adoption.razor"], 0.92, 0.425)
    landmark("heart", app.buttons["点赞"], 0.92, 0.518)
    landmark("message", app.buttons["沟通"], 0.92, 0.603)
    landmark("save", app.buttons["收藏"], 0.92, 0.687)
    landmark("share", app.buttons["分享"], 0.92, 0.772)
    landmark("live", app.buttons["直播间"].firstMatch, 0.92, 0.857)
    // The consumer app has four equal tabs and does not offer a creation or placeholder button.
    let tabIDs = ["home", "friends", "messages", "profile"]
    XCTAssertEqual(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "nav.")).count, 4)
    XCTAssertFalse(app.buttons["nav.add"].exists)
    for (index, id) in tabIDs.enumerated() {
      let button = app.buttons["nav." + id]
      landmark(id, button, (CGFloat(index) + 0.5) / 4, 0.928)
      XCTAssertEqual(button.frame.width / viewport.width, 0.25, accuracy: 0.012)
    }
    capture("reference-feed")
    let data = try JSONSerialization.data(
      withJSONObject: coordinates, options: [.prettyPrinted, .sortedKeys])
    let attachment = XCTAttachment(data: data, uniformTypeIdentifier: "public.json")
    attachment.name = "reference-landmarks.json"
    attachment.lifetime = .keepAlways
    add(attachment)
    press("展开文案")
    press("收起文案")
    press("搜索爱宠")
    let search = app.textFields["pet.search.input"].firstMatch
    XCTAssertTrue(search.waitForExistence(timeout: 6))
    search.tap()
    search.typeText("guppy-does-not-match")
    XCTAssertTrue(app.staticTexts["没有找到匹配的爱宠"].waitForExistence(timeout: 5))
    press("关闭")
    for action in ["沟通", "分享"] {
      press(action)
      XCTAssertTrue(app.buttons["account.submit"].waitForExistence(timeout: 5))
      closeAccountSheet()
    }
    press("菜单")
    press("关注爱宠")
    XCTAssertTrue(app.buttons["account.submit"].waitForExistence(timeout: 5))
    closeAccountSheet()
    press("菜单")
    press("全部爱宠")
    XCTAssertTrue(app.textFields["pet.search.input"].firstMatch.waitForExistence(timeout: 6))
    press("关闭")
  }
  func testMemberDirectoryAndShare() throws {
    try fixtureHome()
    try fixtureLogin("NEUTRAL")
    press("菜单")
    press("关注爱宠")
    XCTAssertTrue(app.navigationBars["关注爱宠"].waitForExistence(timeout: 5))
    let visibleFollow = app.buttons.matching(NSPredicate(format: "label == %@", "关注"))
      .allElementsBoundByIndex.first(where: { $0.isHittable })
    try XCTUnwrap(visibleFollow).tap()
    let followed = app.buttons.matching(NSPredicate(format: "label == %@", "已关注")).firstMatch
    XCTAssertTrue(followed.waitForExistence(timeout: 8))
    press("关闭")
    nav("朋友")
    XCTAssertFalse(app.staticTexts["还没有关注的爱宠"].exists)
    nav("首页")
    press("搜索爱宠")
    let result = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "星点")).firstMatch
    XCTAssertTrue(result.waitForExistence(timeout: 6))
    result.tap()
    XCTAssertTrue(app.buttons["pet.adoption.guppy"].waitForExistence(timeout: 7))
    press("分享")
    let options = app.descendants(matching: .any).matching(
      NSPredicate(
        format: "label IN %@", ["拷贝", "复制", "隔空投送", "AirDrop", "Copy", "共享"])
    ).firstMatch
    XCTAssertTrue(options.waitForExistence(timeout: 8))
    capture("member-share-options")
    app.terminate()
    app.launch()
    try fixtureHome()
  }
}
