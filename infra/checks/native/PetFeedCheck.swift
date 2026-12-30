import Foundation
import os

private final class FeedFixture: URLProtocol {
    static let firstPublished = OSAllocatedUnfairLock(initialState: true)
    static let guestReads = OSAllocatedUnfairLock(initialState: 0)
    static let feederCalls = OSAllocatedUnfairLock(initialState: [String]())
    private func jsonBody(_ request: URLRequest) -> [String: Any] {
        let stream = request.httpBodyStream ?? InputStream(data: request.httpBody!)
        stream.open()
        defer { stream.close() }
        return try! JSONSerialization.jsonObject(with: stream) as! [String: Any]
    }
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        let url = request.url!
        precondition(url.host == "petgrowing.com" && url.scheme == "https")
        precondition(request.value(forHTTPHeaderField:"Cookie") == nil)
        precondition(request.value(forHTTPHeaderField: "X-GH-Switch-Wait") ==
                     (url.path == "/app/v1/unit-power/switch" ? "1" : nil))
        let home = #"{"username":"test","today":"2026-12-08","groups":[{"id":"one","species":"猫","age":"成年","count":1,"hearts":1,"days":3,"following":true,"loved":true,"greeted":false,"clip":"a.mp4"},{"id":"two","species":"鱼","age":"成年","count":2,"hearts":0,"days":0,"following":false,"loved":false,"greeted":false,"clip":"../private.mp4"}]}"#
        var payload = home, status = 200
        switch url.path {
        case "/app/v1/feed":
            precondition(request.value(forHTTPHeaderField:"Authorization") == nil)
            Self.guestReads.withLock { $0 += 1 }
            let id = Self.firstPublished.withLock { $0 } ? "one" : "three"
            payload = #"{"username":"","today":"2026-12-08","groups":[{"id":"\#(id)","species":"猫","age":"成年","count":1,"hearts":0,"days":0,"following":false,"loved":false,"greeted":false}]}"#
        case "/app/v1/register","/app/v1/login":
            precondition(request.httpMethod == "POST")
            precondition(request.value(forHTTPHeaderField:"Origin") == PetService.origin)
            payload = "{\"token\":\"sample\",\"home\":" + home + "}"
        case "/app/v1/keeper/plan":
            let room = "9e0b29ac-ef1c-464c-961f-aa61cf9679cc"
            precondition(request.value(forHTTPHeaderField:"Authorization") == "Bearer sample")
            if request.httpMethod == "POST" {
                let body = jsonBody(request)
                precondition(body["channel"] as? String == room && body["pet"] as? String == "one")
                precondition(body["kit"] as? String == "k" && body["revision"] as? Int == 3)
                precondition(body["smartToken"] as? String == "devices")
                if body["action"] as? String == "approve" {
                    precondition(body["id"] as? String == "proposal" && body["modesConfirmed"] as? Bool == true)
                } else {
                    precondition(body["action"] as? String == "smart")
                    precondition(body["approvalToken"] as? String == "plan" && body["mealAt"] as? String == "10:00")
                    precondition(body["confirmed"] as? Bool == true && body["start"] as? Bool == true)
                    let smart = body["smart"] as! [String: Any]
                    precondition(Set(smart.keys) == ["feed","baskOn","baskOff","weekdays","extraTimes","devices"])
                    let devices = smart["devices"] as! [String: Bool]
                    let automatic = smart["feed"] as! Bool
                    precondition(devices == ["light":automatic, "bask":automatic, "oxygen":automatic])
                    precondition(smart["extraTimes"] as? [String] == ["12:00","14:00","16:00"])
                    precondition(smart["weekdays"] as? [Int] == [1,2,3,4,5,6,7])
                }
                payload = #"{"plan":null}"#
            } else {
                precondition(url.query == "pet=one&channel=" + room)
                payload = #"""
                  {"plan":{"kit":"k","unit":"缸","species":"东部锦龟","age":"成龟","revision":3,"enabled":false,
                    "canEdit":true,"canEnable":true,"canSuggest":false,"online":true,"ready":true,"hasPump":true,
                    "requiresConsent":true,"canReview":true,"canAssess":true,"assessmentCurrent":false,
                    "approvalToken":"plan","outlets":[],"reason":"","basis":[],"tasks":[],"history":[],"suggestions":[],
                    "lightOn":"08:00","lightOff":"20:00","mealAt":"11:00","oxygenAt":"06:00","note":"",
                    "painted":{"canEdit":true,"token":"devices","hold":false,"baskReady":true,
                      "lightReason":"","baskReason":"","oxygenReason":"","feedReason":"",
                      "recommended":{"lightOn":"08:00","lightOff":"20:00","mealAt":"10:00","oxygenAt":"06:00",
                        "smart":{"feed":true,"baskOn":"09:00","baskOff":"19:00","weekdays":[1,2,3,4,5,6,7],
                                 "extraTimes":["12:00","14:00","16:00"]}},
                      "feeder":{"ready":true,"linked":false,"active":false,"automatic":false,"seconds":0.5,
                                "dailyLimit":4,"minGapMinutes":90,"reason":"","times":[],"weekdays":[]}}}}
                  """#
            }
        case "/app/v1/unit-power/feeder":
            precondition(request.httpMethod == "POST" && request.value(forHTTPHeaderField:"Authorization") == "Bearer sample")
            precondition(url.query == "pet=one&channel=9e0b29ac-ef1c-464c-961f-aa61cf9679cc")
            let body = jsonBody(request)
            precondition(Set(body.keys) == ["kit", "request", "revision", "kind"])
            precondition(body["kit"] as? String == "0945ce15-44e0-434f-b81a-f1e2f13d3773" && body["revision"] as? Int == 7)
            precondition(UUID(uuidString: body["request"] as! String) != nil)
            let kind = body["kind"] as! String
            let call = Self.feederCalls.withLock { $0.append(kind); return $0.count }
            payload = call == 3 ? #"{"ok":false}"# : #"{"ok":true}"#
        case "/app/v1/unit-power", "/app/v1/unit-power/switch":
            precondition(request.value(forHTTPHeaderField:"Authorization") == "Bearer sample")
            let channel = "9e0b29ac-ef1c-464c-961f-aa61cf9679cc"
            let ticket = "3437399f-a057-4d20-b75b-609c3fe1a68a"
            if url.query == "pet=legacy&channel=" + channel + "&feeder=ms" {
                precondition(request.httpMethod == "GET")
                payload = #"{"units":[]}"#
            } else {
                if url.path.hasSuffix("/switch") {
                    precondition(request.httpMethod == "POST" && url.query == "pet=one&channel=" + channel)
                    let body = jsonBody(request)
                    let basking = body["outlet"] as? Int == 4
                    precondition(basking || body["outlet"] as? Int == 3)
                    precondition(body["kit"] as? String == "k")
                    precondition(body["expected"] as? Bool == basking && body["on"] as? Bool == !basking)
                    let id = basking ? body["request"] as! String : ticket
                    payload = #"{"id":"\#(id)","status":"queued"}"#
                } else {
                    precondition(request.httpMethod == "GET" && url.query == "pet=one&channel=" + channel + "&feeder=ms")
                    payload = #"""
                    {"channel":"\#(channel)","units":[{"kit":"k","name":"缸","observed":1797212812345,
                     "outlets":[{"outlet":1,"label":"加热器","on":false,"canStart":false},
                                {"outlet":2,"label":"氧气泵","on":null,"canStart":false},
                                {"outlet":3,"label":"照明灯","on":false,"canStart":true},
                                {"outlet":4,"label":"晒背灯","on":true,"canStart":false}],
                     "latest":{"id":"\#(ticket)","status":"sent"}}]}
                    """#
                }
            }
        case "/app/v1/account/nickname", "/app/v1/account/password":
            precondition(request.httpMethod == "POST" && url.query == nil)
            precondition(request.value(forHTTPHeaderField:"Origin") == PetService.origin)
            precondition(request.value(forHTTPHeaderField:"Authorization") == "Bearer sample")
            payload = url.path.hasSuffix("nickname") ? #"{"id":"member","nickname":"新昵称"}"# : #"{"ok":true}"#
        case "/app/v1/home", "/app/v1/interact", "/app/v1/logout":
            if request.value(forHTTPHeaderField:"Authorization") == "Bearer expired" {
                status = 401
                payload = #"{"code":"SIGN_IN"}"#
            } else {
                precondition(request.value(forHTTPHeaderField:"Authorization") == "Bearer sample")
            }
        default: fatalError("Unexpected request")
        }
        let response = HTTPURLResponse(url:url,statusCode:status,httpVersion:nil,headerFields:nil)!
        client?.urlProtocol(self,didReceive:response,cacheStoragePolicy:.notAllowed)
        client?.urlProtocol(self,didLoad:Data(payload.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}
private final class ScaleFeedFixture: URLProtocol {
    static let records = 6_000
    static let reads = OSAllocatedUnfairLock(initialState: [Int]())
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        let url = request.url!
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let member = url.path != "/app/v1/feed"
        func row(_ n: Int) -> [String: Any] {
            var value: [String: Any] = ["id":"work-\(n)", "species":"猫", "name":"小夏", "title":"成长日记-\(n)",
                "age":"成年", "count":1, "hearts":0, "days":3, "following":false, "loved":false, "greeted":false]
            if n != 0 { value["petId"] = "work-0" }
            return value
        }
        func send(_ payload: [String: Any], status: Int = 200) {
            let response = HTTPURLResponse(url:url,statusCode:status,httpVersion:nil,headerFields:nil)!
            client?.urlProtocol(self,didReceive:response,cacheStoragePolicy:.notAllowed)
            client?.urlProtocol(self,didLoad:try! JSONSerialization.data(withJSONObject: payload))
            client?.urlProtocolDidFinishLoading(self)
        }
        if member { precondition(request.value(forHTTPHeaderField: "Authorization") == "Bearer sample") }
        if url.path == "/app/v1/search" {
            let term = query.first { $0.name == "q" }?.value
            if term == "legacy" { send(["code":"NOT_FOUND"], status:404); return }
            precondition(term == "中 &+")
            if let after = query.first(where: { $0.name == "after" })?.value {
                precondition(after == "pos+&=2")
                send(["pets":[row(0)],"works":[row(1),row(2)],"nextCursor":NSNull()])
            } else {
                send(["pets":[row(0)],"works":[row(0),row(1)],"nextCursor":"pos+&=2"])
            }
            return
        }
        if url.path == "/app/v1/interact" || url.path == "/app/v1/read" {
            precondition(request.value(forHTTPHeaderField: "X-GH-Catalog") == "window-v1")
            var pet = row(0), work = row(1)
            pet["following"] = true
            work["following"] = true; work["saved"] = true
            send(["username":"test","today":"fixture","catalogMode":"patch",
                  "groups":url.path == "/app/v1/read" ? [] : [pet,work],
                  "messages":[["id":"ack","body":"已读","seen":true,"time":100]]])
            return
        }
        let offset: Int
        if member && query.isEmpty {
            precondition(url.path == "/app/v1/home" && request.value(forHTTPHeaderField: "X-GH-Catalog") == nil)
            offset = 0
        } else {
            precondition(query.first(where: { $0.name == "limit" })?.value == "24")
            let cursor = query.first(where: { $0.name == "after" })?.value
            if let cursor {
                precondition(cursor.hasPrefix("pos+&="))
                offset = Int(cursor.dropFirst(6))!
            } else { offset = 0 }
            if !member { Self.reads.withLock { $0.append(offset) } }
        }
        let end = member && query.isEmpty ? Self.records : min(offset + 24, Self.records)
        send(["username":member ? "test" : "", "today":"fixture",
              "groups":(offset..<end).map(row), "nextCursor":end < Self.records ? "pos+&=\(end)" as Any : NSNull()])
    }
}

@main struct PetFeedCheck {
    static func main() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [FeedFixture.self]
        let service = PetService(configuration:config)
        let channel = "9e0b29ac-ef1c-464c-961f-aa61cf9679cc"
        let care = try await service.keeperPlan(pet: "one", token: "sample", channel: channel)!
        let preset = care.painted!.recommended
        let clock = preset.draft(note: care.note)
        let dispenser = care.painted!.feeder!
        precondition(care.smart == nil && preset.smart.issue(clock, feeder: dispenser) == nil)
        precondition(preset.smart.portions == 4 && dispenser.dailyTarget(4).contains("2 秒"))
        precondition(preset.smart.times(clock) == ["10:00", "12:00", "14:00", "16:00"])
        for extra in [["10:59"], ["11:20"], ["19:00"], ["12:00", "11:30"], ["12:00","14:00","16:00","18:00"]] {
            var draft = preset.smart
            draft.extraTimes = extra
            precondition(draft.issue(clock, feeder: dispenser) != nil)
        }
        let single = try JSONDecoder().decode(KeeperPlan.Smart.self, from: Data(
            #"{"feed":true,"baskOn":"09:00","baskOff":"19:00","weekdays":[1]}"#.utf8))
        precondition(single.extraTimes.isEmpty && single.portions == 1)
        precondition(!single.explicitModes && single.devices.light && single.devices.bask && single.devices.oxygen)
        _ = try await service.changePlan(pet: "one", token: "sample", plan: care,
            edit: .smart(clock, preset.smart, start: true), channel: channel)
        var modes = preset.smart
        var custom = clock
        custom.mealAt = "08:30"
        precondition(modes.issue(custom) != nil)
        modes.devices.bask = false
        precondition(modes.issue(custom) == nil)
        custom.mealAt = "07:00"
        precondition(modes.issue(custom) != nil)
        modes.devices.light = false
        custom.lightOff = "08:01"
        precondition(modes.issue(custom) == nil)
        modes.devices.bask = true
        precondition(modes.issue(custom) != nil)
        modes.devices.bask = false
        modes.devices.oxygen = false
        modes.feed = false
        precondition(!modes.automatic && !modes.summary(custom).contains(":"))
        custom.mealAt = "10:00"
        _ = try await service.changePlan(pet: "one", token: "sample", plan: care,
            edit: .smart(custom, modes, start: true), channel: channel)
        let proposal = try JSONDecoder().decode(KeeperPlan.Pending.self, from: Data(#"""
            {"id":"proposal","at":0,"approved":0,"required":1,"canApprove":true,"canWithdraw":false,
             "automatic":true,"lightOn":"08:00","lightOff":"20:00","mealAt":"10:00","oxygenAt":"06:00",
             "note":"","reason":"","smart":{"devices":{"light":true,"bask":false,"oxygen":true},
             "feed":false,"baskOn":"09:00","baskOff":"19:00","weekdays":[1]}}
            """#.utf8))
        precondition(proposal.smart!.explicitModes && proposal.smart!.devices.bask == false)
        _ = try await service.changePlan(pet: "one", token: "sample", plan: care,
            edit: .approve(proposal), channel: channel)
        print("PASS: independent modes hide manual times and bind proposal confirmation to all four choices")
        print("PASS: owner plan scopes four calibrated pulses to a room, enforces daylight and minimum intervals")
        let unit = try await service.powerUnit(pet: "one", channel: channel, token: "sample")!
        precondition(unit.observed == 1_797_212_812_345)
        precondition(unit.feeder == nil, "Older room responses omit feeder telemetry")
        precondition(unit.outlets.map(\.available) == [false, false, true, true] && unit.latest?.waiting == true)
        precondition(unit.outlets.map(\.stateLabel) == ["启动保护中", "暂无读数", "已关闭", "已开启"])
        precondition(unit.outlets.map(\.requiresConfirmation) == [true, true, false, true])
        let basking = unit.outlets[3]
        var toggle = PowerUnit.PendingSwitch(kit: unit.kit, outlet: unit.outlets[2])
        let start = toggle.started
        func report(_ status: String, on: Bool? = true, kit: String = "k", id: UUID? = nil) -> PowerUnit {
            let outlet = PowerUnit.Outlet(outlet: 3, label: "照明灯", on: on, canStart: true)
            let receipt = PowerUnit.Receipt(id: id ?? toggle.request, status: status)
            return PowerUnit(kit: kit, name: "缸", outlets: [basking, outlet], latest: receipt, feeder: nil)
        }
        precondition(toggle.activity == "开启中" && toggle.readDelay(at: start) == .seconds(1))
        precondition(toggle.result(in: report("confirmed")) == "照明灯已开启", "A poll can beat the POST")
        precondition(toggle.result(in: report("confirmed", id: UUID()), at: start) == nil)
        precondition(toggle.result(in: report("confirmed", kit: "another"))!.contains("已变更"))
        precondition(toggle.result(in: report("confirmed", on: nil))!.contains("核对"))
        precondition(toggle.result(in: report("confirmed", on: false))!.contains("核对"))
        toggle.submitting = false
        precondition(toggle.readDelay(at: start + .seconds(2)) == .milliseconds(300))
        precondition(toggle.readDelay(at: start + .seconds(5)) == .milliseconds(500))
        precondition(toggle.readDelay(at: start + .seconds(8)) == .seconds(1))
        precondition(toggle.result(in: report("queued"), at: start) == nil)
        precondition(toggle.result(in: report("sent"), at: start + .seconds(14)) == nil)
        precondition(toggle.result(in: report("sent"), at: start + .seconds(15))!.contains("未收到回执"))
        precondition(toggle.result(in: report("blocked"))!.contains("未执行"))
        precondition(toggle.result(in: report("unknown"))!.contains("未确认"))
        precondition(toggle.result(in: report("cancelled"))!.contains("已取消"))
        precondition(PowerUnit.PendingSwitch(kit: unit.kit, outlet: basking).activity == "关闭中")
        print("PASS: switch wait is opt-in, polling backs off, success requires matching receipt and current reading")
        precondition(basking.label == "晒背灯" && basking.outlet == 4)
        let staleOutlet = PowerUnit.Outlet(outlet: 4, label: basking.label, on: nil, canStart: true)
        precondition(!staleOutlet.available && staleOutlet.stateLabel == "暂无读数")
        let off = try await service.switchOutlet(pet: "one", channel: channel, kit: unit.kit,
            outlet: basking.outlet, expected: basking.on!, request: UUID(), token: "sample")
        precondition(off.status == "queued")
        print("PASS: S4 requires confirmation, distinguishes missing readings and permits shutoff independently of S3")
        let monitored = try JSONDecoder().decode(PowerUnit.self, from: Data(#"""
          {"kit":"k","name":"缸","observed":0,"feeder":{"observed":1797212812345,"on":true},
           "outlets":[{"outlet":1,"label":"加热器","on":null,"canStart":false},
                      {"outlet":2,"label":"氧气泵","on":null,"canStart":false},
                      {"outlet":3,"label":"照明灯","on":null,"canStart":false}]}
          """#.utf8))
        let feeder = monitored.feeder!
        let at = Date(timeIntervalSince1970: 1_797_212_812.345)
        precondition(monitored.outlets.map(\.available) == [false, false, false])
        precondition(feeder.power(at: at.addingTimeInterval(14.999)) == true)
        precondition(feeder.power(at: at.addingTimeInterval(15)) == nil)
        precondition(feeder.power(at: at.addingTimeInterval(-3)) == nil)
        precondition(PowerUnit.Feeder(observed: feeder.observed, on: false).power(at: at) == false)
        precondition(PowerUnit.Feeder(observed: feeder.observed, on: nil).power(at: at) == nil)
        print("PASS: optional feeder telemetry is independent of outlet availability and expires at 15 seconds")
        func power(_ changes: [String: Any] = [:], plan edits: [String: Any] = [:], on: Bool? = false) -> PowerUnit {
            let plan: [String: Any] = ["seconds":1,"dailyLimit":3,"minGapMinutes":120,"weekdays":[1,3,5],
                                       "times":["07:30"],"automatic":true,"remote":true]
            let control: [String: Any] = ["plan":plan.merging(edits) { _, new in new },"pulse":1,"usedCount":1,
                                          "revision":7,"canFeed":true,"pending":false,"review":false,"reason":"可投喂"]
            let monitor: [String: Any] = ["observed":feeder.observed,"on":on as Any,"control":control.merging(changes) { _, new in new }]
            let sample: [String: Any] = ["kit":"0945ce15-44e0-434f-b81a-f1e2f13d3773","name":"测试","outlets":[],"feeder":monitor]
            return try! JSONDecoder().decode(PowerUnit.self, from: JSONSerialization.data(withJSONObject: sample))
        }
        let live = power()
        let portion = live.feeding(playing: true, at: at).portion!
        precondition(portion.plan.seconds == 1 && portion.usedCount == 1 && portion.plan.dailyLimit == 3)
        precondition(portion.manualLimit == nil && portion.plan.reservedCount == 0)
        let half = power(["halfSecond":true], plan:["seconds":0.5])
        precondition(power(plan:["seconds":0.5]).feeding(playing:true, at:at).portion == nil)
        precondition(power(["halfSecond":false], plan:["seconds":0.5]).feeding(playing:true, at:at).portion == nil)
        let halfChoice = half.feeding(playing:true, at:at).portion!
        precondition(halfChoice.plan.seconds == 0.5 && halfChoice.plan.durationLabel == "0.5 秒")
        precondition(portion.plan.durationLabel == "1 秒" && halfChoice.target == portion.target)
        precondition(halfChoice != portion, "Changing duration must invalidate confirmation even at the same revision")
        precondition(half.feeding(playing:true, at:at.addingTimeInterval(1)).portion == halfChoice)
        precondition(half.feeding(playing:false, at:at).portion == nil)
        for invalid in [-1.0, 0, 0.25, 0.5001, 0.75, 1.01, 2] {
            let unsupported = power(plan:["seconds":invalid])
            precondition(unsupported.feeding(playing:true, at:at).portion == nil && unsupported.feederTarget == portion.target)
        }
        for pulse in [0, 2] {
            precondition(power(["pulse":pulse,"halfSecond":true], plan:["seconds":0.5]).feeding(playing:true, at:at).portion == nil)
        }
        print("PASS: 0.5 and 1 second plans require a one-second device pulse and distinct confirmations")
        let reserved: [String: Any] = ["dailyLimit":6,"minGapMinutes":0,"reserveAutomatic":true,"times":["11:00","17:00"]]
        let lastManual = power(["usedCount":5,"manualUsed":3,"manualLimit":4], plan:reserved)
        let lastChoice = lastManual.feeding(playing: true, at: at).portion!
        precondition(lastChoice.manualUsed == 3 && lastChoice.manualLimit == 4 && lastChoice.plan.reservedCount == 2)
        precondition(lastChoice.plan.minGapMinutes == 0)
        let exhausted = power(["usedCount":4,"manualUsed":4,"manualLimit":4], plan:reserved)
        precondition(exhausted.feeding(playing: true, at: at).portion == nil && exhausted.feederTarget == portion.target)
        precondition(power(plan:reserved).feeding(playing: true, at: at).portion == nil)
        precondition(power(["usedCount":5,"manualUsed":3,"manualLimit":3], plan:reserved).feeding(playing: true, at: at).portion == nil)
        print("PASS: older servers retain their original shared and reserved limits")
        let independent: [String: Any] = ["manualIndependent":true, "canSetAutomatic":true,
            "manualLimit":NSNull(), "manualUsed":5, "usedCount":7, "halfSecond":true]
        let saved: [String: Any] = ["seconds":0.5, "dailyLimit":2, "minGapMinutes":60,
            "times":["10:00","16:00"], "reserveAutomatic":true, "automatic":false]
        let manual = power(independent, plan:saved)
        let auto = power(independent, plan:saved.merging(["automatic":true]) { _, new in new })
        for sample in [manual, auto] {
            let choice = sample.feeding(playing:true, at:at).portion
            precondition(choice?.manualUsed == 5 && choice?.plan.seconds == 0.5)
            precondition(sample.automaticIssue(at:at) == nil)
            precondition(sample.feeding(playing:false, at:at).portion == nil)
            precondition(sample.feeding(playing:true, at:at.addingTimeInterval(15)).portion == nil)
        }
        precondition(auto.feeding(playing:true, at:at).portion != manual.feeding(playing:true, at:at).portion)
        precondition(manual.automaticIssue(at:at.addingTimeInterval(15)) != nil)
        precondition(auto.automaticIssue(at:at.addingTimeInterval(15)) == nil)
        precondition(live.automaticIssue(at:at) != nil)
        for change: [String: Any] in [["pending":true], ["review":true], ["pulse":2], ["halfSecond":false]] {
            let unit = power(independent.merging(change) { _, new in new }, plan:saved)
            precondition(unit.automaticIssue(at:at) != nil)
            precondition(unit.feeding(playing:true, at:at).portion == nil)
        }
        print("PASS: manual feeds remain available with timers on or off and all automatic portions used")
        precondition(live.feeding(playing: false, at: at).portion == nil && live.feeding(playing: true, at: at.addingTimeInterval(15)).portion == nil)
        precondition(monitored.feederTarget == nil && monitored.feeding(playing: true, at: at).portion == nil)
        precondition(power(["revision":8]).feeding(playing: true, at: at).portion != portion)
        for blocked in [power(on: true), power(on: nil), power(["canFeed":false]), power(["pending":true]),
                        power(["review":true]), power(["pulse":2]), power(["pulse":NSNull()]), power(["plan":NSNull()]),
                        power(["usedCount":3]), power(plan:["seconds":2]), power(plan:["remote":false])] {
            precondition(blocked.feeding(playing: true, at: at).portion == nil && blocked.feederTarget == portion.target)
        }
        let paused = power(["canFeed":false, "reason":"未开启远程喂食"],
                           plan: ["remote":false, "automatic":false])
        precondition(paused.feeding(playing: true, at: at) == .paused(automatic: false))
        precondition(paused.feederTarget == portion.target && paused.feeding(playing: true, at: at).portion == nil)
        let waiting = power(["pending":true]).feeding(playing: true, at: at)
        precondition(waiting.portion == nil && waiting.reason!.contains("回执"))
        precondition(paused.feeding(playing: false, at: at).reason!.contains("喂食设置"))
        precondition(power(plan: ["remote":false]).feeding(playing: true, at: at) == .paused(automatic: true))
        precondition(power(["review":true], plan: ["remote":false]).feeding(playing: true, at: at).reason!.contains("现场"))
        precondition(live.feeding(playing: true, at: at.addingTimeInterval(14.999)).portion == portion)
        precondition(live.feeding(playing: true, at: at.addingTimeInterval(15)).reason!.contains("最新读数"))
        precondition(live.feeding(playing: false, at: at).reason!.contains("直播"))
        precondition(exhausted.feeding(playing: true, at: at).reason!.contains("手动"))
        let denied = power(["canFeed":false, "reason":"今天未安排喂食"])
        precondition(denied.feeding(playing: true, at: at) == .blocked("今天未安排喂食"))
        print("PASS: show remote pause, review, stale data, live playback, quota and server reasons separately")
        for kind in [PowerUnit.Feeder.Action.feed, .stop] {
            try await service.requestFeeder(kind, target: portion.target, request: UUID(), pet: "one", channel: channel, token: "sample")
        }
        do {
            try await service.requestFeeder(.feed, target: portion.target, request: UUID(), pet: "one", channel: channel, token: "sample")
            preconditionFailure("Negative acknowledgement must not be treated as an accepted request")
        } catch PetService.Issue.api("RECEIPT") {}
        precondition(FeedFixture.feederCalls.withLock { $0 } == ["feed", "stop", "feed"])
        for kind in [PowerUnit.Feeder.Action.autoOff, .autoOn] {
            try await service.requestFeeder(kind, target: portion.target, request: UUID(), pet: "one", channel: channel, token: "sample")
        }
        precondition(FeedFixture.feederCalls.withLock { $0 } == ["feed", "stop", "feed", "autoOff", "autoOn"])
        print("PASS: timed feed eligibility, independent stop, scoped commands and no retry on ambiguous delivery")
        let receipt = try await service.switchOutlet(pet: "one", channel: channel, kit: unit.kit,
            outlet: 3, expected: false, request: unit.latest!.id, token: "sample")
        precondition(receipt.id == unit.latest?.id && receipt.status == "queued")
        do {
            _ = try await service.powerUnit(pet: "legacy", channel: channel, token: "sample")
            preconditionFailure("Unscoped device list must not be shown in a live room")
        } catch PetService.Issue.api("ROOM_CHANGED") {}
        do {
            _ = try await service.switchOutlet(pet: "one", channel: channel, kit: unit.kit,
                outlet: 3, expected: false, request: UUID(), token: "sample")
            preconditionFailure("An unrelated command receipt must not be accepted")
        } catch PetService.Issue.api("RECEIPT") {}
        print("PASS: room-scoped power, stale and interlocked controls, matching command receipts")
        let preview = try await service.timeline(token:nil)
        precondition(!preview.signedIn && preview.groups.map(\.id) == ["one"])
        for register in [true,false] {
            let (token,home) = try await service.signIn(register:register,username:"test",password:"fixture123")
            precondition(home.signedIn && home.groups.count == 2 && home.favorites.map(\.id) == ["one"])
            precondition(home.groups[0].movie?.absoluteString == "https://petgrowing.com/app-clips/a.mp4")
            precondition(home.groups[1].movie == nil)
            _ = try await service.timeline(token:token)
            _ = try await service.interact("heart",group:"one",token:token)
            try await service.logout(token:token)
        }
        let stem = "asset-" + String(repeating: "b", count: 64)
        let image = TrialPage(image: stem + ".jpg", text: "")
        precondition(image.url?.path == "/app/v1/assets/" + image.image)
        var media = preview.groups[0]
        media.compactClip = image.image
        precondition(media.compactMovie == nil)
        media.compactClip = stem + ".mp4"
        precondition(media.compactMovie?.lastPathComponent == media.compactClip)
        for malformed in [stem + ".mp4", "../" + image.image, image.image + "?x=1", "asset-0.jpg"] {
            precondition(TrialPage(image: malformed, text: "").url == nil)
        }
        print("PASS: cached immutable media URLs keep file type and path validation")
        let family = try JSONDecoder().decode(PetTimeline.self, from: JSONSerialization.data(withJSONObject: [
            "username": "member", "today": "", "me": ["id": "member", "nickname": "member"],
            "groups": [("a", "a"), ("b", "b"), ("b1", "b"), ("a1", "a"), ("other", "other"), ("other1", "other")].map { id, petID -> [String: Any] in
                var row: [String: Any] = ["id": id, "species": "鱼", "age": "", "count": 1, "hearts": 0, "days": 0,
                                          "following": petID == "a", "loved": false, "greeted": false]
                if id != petID { row["petId"] = petID }
                if petID == "b" { row["owner"] = ["id": "member", "nickname": "member"] }
                if petID == "other" {
                    row["owner"] = ["id": "another", "nickname": "another"]
                    row["name"] = "小东东们"
                    row["species"] = "东部锦龟"
                    row["members"] = ["小锦", "青团", "豆沙"]
                    row["count"] = 3
                    row["adoptable"] = true
                    row["adoption"] = "已认养"
                }
                return row
            }
        ]))
        let directory = try JSONDecoder().decode([FeedLiveRoom].self, from: Data(#"""
          [{"unit":"public-unit","title":"小鱼之家","following":true,"pets":[{"id":"a","name":"阿鱼"},{"id":"other","name":"小东东们","following":true,"species":"龟","portrait":"dawn"}],
            "viewers":2,"hearts":7,"gifts":1,"leaders":[{"person":{"id":"public-id","nickname":"泡泡","host":false},"score":8}],
            "audience":[{"id":"public-id","nickname":"泡泡","host":false}]},
           {"pets":[{"id":"b","name":"栗子"}]}]
          """#.utf8))
        precondition(directory[0].contains("other") && directory[0].followed)
        precondition(directory[0].viewers == 2 && directory[0].hearts == 7)
        precondition(directory[0].audience?.first?.nickname == "泡泡")
        precondition(directory[0].gifts == 1 && directory[0].leaders?.first?.score == 8)
        precondition(directory[0].leaders?.first?.person == directory[0].audience?.first)
        let livePet = directory[0].card(for: directory[0].pets[1])
        precondition(livePet.following && livePet.species == "龟" && livePet.portrait == "dawn")
        precondition(!directory[1].followed && directory[1].viewers == nil)
        precondition(directory[0].identity == "public-unit" && livePet.displayName == "小鱼之家")
        let unitPages = Set(directory[0].pets.map(\.id))
        let followed = family.applying(family.followPatch(pages: unitPages, following: true))
        precondition(followed.favorites.map(\.id) == ["a", "a1", "other", "other1"])
        let unfollowed = followed.applying(followed.followPatch(pages: unitPages, following: false))
        precondition(unfollowed.favorites.isEmpty)
        precondition(unfollowed.groups[4].owner?.id == "another")
        print("PASS: live directory, partial rollout and unit-wide follow receipts")
        var order = FeedRecommendations()
        precondition(order.ordered(family.groups, member: family.me).first?.petIdentity == "b")
        order.visit(family.groups[0], seconds: 0.5)
        order.visit(family.groups[4], seconds: 8, opened: true)
        let ranked = order.ordered(family.groups, member: nil)
        let pinned = order.ordered(family.groups.reversed(), member: nil, keeping: ranked.map(\.id))
        precondition(pinned.map(\.id) == ranked.map(\.id))
        precondition(Set(ranked.map(\.id)).count == family.groups.count)
        let related = FeedRecommendations.related(to: family.groups[4], in: family.groups)
        precondition(related.ids.prefix(2) == ["other", "other1"])
        precondition(related.ids.count == family.groups.count)
        let firstBatch = FeedRecommendations.related(to: family.groups[4], in: Array(family.groups.prefix(5)))
        let additional = FeedRecommendations.related(to: family.groups[4], in: family.groups, keeping: firstBatch.ids)
        precondition(additional.ids == firstBatch.ids + ["other1"])
        print("PASS: recommendation ranking, stable pagination and related unit works")
        let rooms = try JSONDecoder().decode([FeedLiveRoom].self, from: Data("""
          [{"pets":[{"id":"a","name":"A"}]},{"pets":[]},{"pets":[{"id":"b","name":"B"}]},
           {"pets":[{"id":"c","name":"C"}]}]
          """.utf8))
        let first = await FeedCatalogue.prepare(family, recommendations: order, keeping: family.groups.map(\.id), rooms: rooms)
        precondition(first.discover.ids == ["a", "unit-live:a", "b", "b1", "a1", "other", "unit-live:b", "other1", "unit-live:c"])
        precondition(first.members.cards(for: "a").ids == ["a","a1"])
        let relatedWithRooms = FeedRecommendations.related(to: family.groups[0], in: first.discover)
        precondition(relatedWithRooms.ids == ["a","a1","b","b1","other","other1"])
        print("PASS: live slots keep a stable order and do not enter related works")
        var renamed = family
        let profile = try await service.changeAccount(.nickname("新昵称"), token: "sample")!
        renamed.updateProfile(profile)
        precondition(renamed.me == profile && renamed.groups[1].owner == profile && renamed.groups[2].owner == profile)
        precondition(renamed.groups[0].owner == nil && renamed.groups[4].owner == family.groups[4].owner)
        renamed.updateProfile(TrialPerson(id: "other", nickname: "不应更新"))
        precondition(renamed.me == profile)
        let result = try await service.changeAccount(.password(current: "fixture123", new: "fixture456"), token: "sample")
        precondition(result == nil)
        print("PASS: authenticated account edits and immediate public profile rename on matching works")
        let feeds = MemberPetFeeds(family)
        precondition(feeds.pets.map(\.id) == ["a", "b"])
        precondition(feeds.cards(for: nil).ids == ["a", "a1"] && feeds.cards(for: "b").ids == ["b", "b1"])
        precondition(feeds.cards(for: "removed").ids == ["a", "a1"])
        var patch = family
        patch.catalogMode = "patch"
        patch.groups = [family.groups[4]]
        precondition(patch.groups[0].adoptionLabel(for: family.me) == "可认养")
        patch.groups[0].adoptedAt = 1234
        let joined = family.applying(patch)
        precondition(MemberPetFeeds(joined).cards(for: "other").ids == ["other", "other1"])
        let merged = await FeedCatalogue.prepare(patch, merging: family, recommendations: order,
          keeping: first.discover.ids, rooms: rooms, relatedTo: "other", relatedOrder: ["other", "other1"])
        precondition(merged.discover.ids == first.discover.ids)
        precondition(merged.members.cards(for: "other").ids == ["other", "other1"])
        precondition(merged.related?.ids.prefix(2) == ["other", "other1"])
        precondition(merged.related?.exactCard("other1")?.isAdopted(by: family.me) == true)
        precondition(merged.related?.channels.contains(where: { $0.format == "live" }) == false)
        let tank = PetCatalogueSearch.match(joined.groups, term: "青团")
        precondition(tank.pets.map(\.displayName) == ["小东东们"])
        precondition(tank.pets.first?.directorySummary == "3 只东部锦龟 · 小锦、青团、豆沙")
        precondition(tank.works.map(\.id) == ["other", "other1"])
        precondition(joined.groups[5].adoptionLabel(for: family.me) == "已认养")
        precondition(!joined.groups[5].following && joined.groups[5].owner?.id == "another")
        patch.groups[0].adoptedAt = nil
        precondition(MemberPetFeeds(joined.applying(patch)).pets.map(\.id) == ["a", "b"])
        print("PASS: private adoption and release propagate to sibling works without changing public keepers or follows")
        var refresh = PetFeedRefresh()
        precondition(!refresh.network(true) && !refresh.pending, "initial Wi-Fi must not duplicate launch loading")
        precondition(!refresh.network(false))
        FeedFixture.firstPublished.withLock { $0 = false }
        precondition(refresh.network(true))
        precondition(!refresh.network(true), "duplicate network updates must coalesce")
        precondition(!refresh.begin(queuedOnly:true, ready:false) && refresh.pending, "busy UI must retain revalidation")
        precondition(refresh.begin(queuedOnly:true, ready:true))
        let afterReconnect = try await service.timeline(token:nil)
        precondition(afterReconnect.groups.map(\.id) == ["three"] && !refresh.begin(queuedOnly:true,ready:true))
        do {
            _ = try await service.timeline(token:"expired")
            preconditionFailure("Expired account returned member content")
        } catch PetService.Issue.api("SIGN_IN") {
            refresh.request()
        }
        precondition(refresh.begin(queuedOnly:true, ready:true))
        let recoveredGuest = try await service.timeline(token:nil)
        precondition(!recoveredGuest.signedIn && recoveredGuest.groups.map(\.id) == ["three"])
        precondition(FeedFixture.guestReads.withLock { $0 } == 3, "open, single reconnect, single account recovery")
        print("PASS: revalidated withdrawn media after reconnect, coalesced busy/duplicate updates and recovered the published guest feed after member expiry")
        print("PASS: preview, registration, login, multiple channels, safe clip paths, interaction and logout")
        let scaleConfig = URLSessionConfiguration.ephemeral
        scaleConfig.protocolClasses = [ScaleFeedFixture.self]
        let scale = PetService(configuration: scaleConfig)
        var page = try await scale.timeline(token: nil)
        precondition(page.groups.count == 24 && ScaleFeedFixture.reads.withLock { $0 } == [0])
        let cursor = page.nextCursor!
        let more = try await scale.cataloguePage(token: nil, after: cursor)
        let snapshot = await FeedCatalogue.appending(more, after: cursor, to: page, recommendations: order,
          keeping: page.groups.map(\.id), rooms: [])
        precondition(Array(snapshot.discover.ids.prefix(24)) == page.groups.map(\.id) && snapshot.all.ids.count == 48)
        let stale = await FeedCatalogue.appending(more, after: "stale", to: page, recommendations: order,
          keeping: [], rooms: [])
        precondition(stale.all.ids == page.groups.map(\.id))
        page.appendPage(more, after: cursor)
        page.appendPage(more, after: cursor)
        precondition(page.groups.count == 48 && Set(page.groups.map(\.id)).count == 48)
        let resumed = try await scale.timeline(token: nil, retaining: "work-42", loadedCount: 48)
        precondition(resumed.groups.count == 48 && resumed.groups[42].id == "work-42")
        let before = PetFeedCards(resumed.groups)
        let after = PetFeedCards(resumed.groups.filter { $0.id != "work-42" })
        precondition(after.retainedSelection("work-42", from: before) == "work-43")
        precondition(ScaleFeedFixture.reads.withLock { $0 } == [0,24,0,24])
        let atTop = try await scale.timeline(token: nil, retaining: "work-4", loadedCount: 48)
        precondition(atTop.groups.count == 24 && ScaleFeedFixture.reads.withLock { $0.last } == 0)
        let deepOrigin = try await scale.timeline(token: nil, retaining: "work-4", origin: "work-42", loadedCount: 48)
        precondition(deepOrigin.groups.count == 48 && deepOrigin.groups[42].id == "work-42")
        var member = try await scale.timeline(token:"sample")
        do {
            precondition(member.groups.count == 24 && member.nextCursor != nil)
            let afterLogin = try await scale.restoring(member, token:"sample", selected:"work-24", loadedCount:48)
            precondition(afterLogin.groups.count == 48 && afterLogin.groups[24].id == "work-24")
            let beforeCrossAccount = member.groups.count
            member.appendPage(more, after: member.nextCursor!)
            precondition(member.groups.count == beforeCrossAccount, "Guest response was applied to a member")
            let patch = try await scale.interact("save", group: "work-1", token: "sample")
            member = member.applying(patch)
            precondition(member.groups.count == 24 && member.groups[1].saved == true && member.groups[12].following)
            precondition(member.groups[12].saved != true && member.nextCursor != nil)
            let read = try await scale.read("ack", token: "sample")
            let metadata = member.applying(read)
            precondition(metadata.messages?.first?.seen == true && metadata.groups.count == 24 && metadata.nextCursor == member.nextCursor)
        }
        print("PASS: member first page 24, sign-in restores the 25th guest card, follow propagates to siblings, save stays per work, read keeps catalogue and cursor")
        var search = try await scale.search("中 &+", token:"sample")
        let continuation = search.nextCursor!
        let searchNext = try await scale.search("中 &+", after:continuation, token:"sample")
        search.append(searchNext, after:continuation)
        search.append(searchNext, after:continuation)
        precondition(search.pets.map(\.id) == ["work-0"] && search.works.map(\.id) == ["work-0","work-1","work-2"] && search.nextCursor == nil)
        do {
            _ = try await scale.search("legacy", token:"sample")
            preconditionFailure("Legacy search should fall back to the complete catalogue")
        } catch PetService.Issue.api("SEARCH_UNAVAILABLE") {}
        print("PASS: authenticated search round-trips UTF-8, plus and ampersand, independently deduplicates pets and works, and falls back on old servers")
        let complete = try await scale.timeline(token: "sample", complete: true)
        precondition(complete.groups.count == ScaleFeedFixture.records)
        let indexedAt = ContinuousClock.now
        let index = PetFeedCards(complete.groups)
        for n in 0..<ScaleFeedFixture.records { precondition(index.card("work-\(n)")?.id == "work-\(n)") }
        let indexing = indexedAt.duration(to: .now)
        let rankingAt = ContinuousClock.now
        let rankedSnapshot = await FeedCatalogue.prepare(complete, recommendations: order, keeping: [], rooms: [])
        let ranking = rankingAt.duration(to: .now)
        precondition(rankedSnapshot.discover.ids == index.ids, "Equal scores must keep the editorial order")
        print("PASS: ranked and indexed 6,000 equal-score works in \(ranking)")
        let searchAt = ContinuousClock.now
        let match = PetCatalogueSearch.match(complete.groups, term: "成长日记-5999")
        precondition(match.pets.isEmpty && match.works.map(\.id) == ["work-5999"])
        print("PASS: 6,000 works, guest first page 24, deep resume 48, duplicate/stale append ignored, full member search; directory build + 6,000 lookups \(indexing), final-title search \(searchAt.duration(to: .now))")
    }
}
