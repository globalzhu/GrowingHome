// Read-only check of the public ECS timeline through the installed app.
extension Acceptance {
  func testPublishedAnimalVideo() async throws {
    XCTAssertNil(ProcessInfo.processInfo.environment["GH_TRIAL_FIXTURE"])
    struct Catalog: Decodable {
      struct Pet: Decodable {
        let id, name, title, format: String
        let clip: String?
      }
      let groups: [Pet]
    }
    let endpoint = try XCTUnwrap(URL(string: "https://petgrowing.com/app/v1/feed"))
    var request = URLRequest(url: endpoint, cachePolicy: .reloadIgnoringLocalCacheData)
    request.timeoutInterval = 15
    let (data, response) = try await URLSession.shared.data(for: request)
    XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
    let groups = try JSONDecoder().decode(Catalog.self, from: data).groups
    let clips = groups.filter {
      $0.format == "video" && $0.clip?.isEmpty == false && $0.clip?.lowercased() != "bloom.mp4"
    }
    XCTAssertFalse(clips.isEmpty, "Publish an identified animal video in the PC editor first")
    let first = try XCTUnwrap(groups.first)
    XCTAssertTrue(app.buttons["pet.adoption." + first.id].waitForExistence(timeout: 12))
    for pet in clips {
      showFeedPet(pet.id, in: groups.map(\.id))
      let title = app.staticTexts[pet.title].firstMatch
      XCTAssertTrue(title.waitForExistence(timeout: 10))
      XCTAssertTrue(app.frame.contains(CGPoint(x: title.frame.midX, y: title.frame.midY)))
      let status = app.staticTexts["media.status." + pet.id].firstMatch
      let rendered = NSPredicate(format: "value == %@ AND label CONTAINS %@", "画面就绪", "爱宠影像")
      let expectation = XCTNSPredicateExpectation(predicate: rendered, object: status)
      let result = await XCTWaiter.fulfillment(of: [expectation], timeout: 10)
      XCTAssertEqual(result, .completed, pet.name)
      capture("public-video-" + pet.id + "-a")
      try await Task.sleep(for: .seconds(1))
      capture("public-video-" + pet.id + "-b")
    }
    if let i = groups.indices.first(where: { i in
      i > 0 && groups[i - 1].format != "video" && clips.contains(where: { $0.id == groups[i].id })
    }) {
      measureRemoteFirstFrame(groups[i].id, previous: groups[i - 1].id, order: groups.map(\.id))
    }
  }
}
