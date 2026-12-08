import Foundation
import Network
struct Connectivity:Sendable {let online,expensive:Bool
    static func updates()->AsyncStream<Self>{
        AsyncStream(bufferingPolicy:.bufferingNewest(1)){continuation in
            let monitor=NWPathMonitor()
            monitor.pathUpdateHandler={path in continuation.yield(Self(online:path.status == .satisfied,expensive:path.isExpensive || path.isConstrained))}
            continuation.onTermination={_ in monitor.cancel()}
            monitor.start(queue:DispatchQueue(label:"org.growinghome.connectivity"))
        }
    }
}
