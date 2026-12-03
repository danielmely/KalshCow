import Foundation

// Live Kalshi odds for KashSniper. Public endpoints, no API key.
// Prices come back as dollar strings (e.g. "0.9000"), not integer cents.

struct KalshiMarket: Decodable, Identifiable {
    var id: String { ticker }
    let ticker: String
    let status: String?
    let close_time: String?
    let yes_bid_dollars: String?
    let yes_ask_dollars: String?
    let no_bid_dollars: String?
    let no_ask_dollars: String?
    let last_price_dollars: String?
    let volume_24h_fp: String?
    let open_interest_fp: String?

    private func cents(_ s: String?) -> Int? {
        guard let s, let v = Double(s) else { return nil }
        return Int((v * 100).rounded())
    }
    var yesAskCents: Int? { cents(yes_ask_dollars) }
    var noAskCents: Int? { cents(no_ask_dollars) }
    /// Ignore dead quotes (0¢ ask / 100¢ ask means nobody is offering).
    var isTradable: Bool {
        guard let y = yesAskCents, let n = noAskCents else { return false }
        return y > 0 && y < 100 && n > 0 && n < 100
    }
    var volume24h: Double { Double(volume_24h_fp ?? "0") ?? 0 }
}

struct MarketsResponse: Decodable {
    let markets: [KalshiMarket]
    let cursor: String?
}

struct Strategy {
    let name: String
    let side: Side
    let targetCents: Int        // price band centre
    let band: Int = 3           // +/- cents counted as a match
    enum Side { case yes, no }
}

final class KalshiLive {
    private let base = "https://external-api.kalshi.com/trade-api/v2"

    /// mve_filter=exclude skips the multi-leg combo markets that otherwise flood
    /// the default list with empty 0¢/100¢ quotes.
    func markets(seriesTicker: String? = nil, limit: Int = 200) async throws -> [KalshiMarket] {
        var comps = URLComponents(string: base + "/markets")!
        var q = [URLQueryItem(name: "limit", value: String(limit)),
                 URLQueryItem(name: "mve_filter", value: "exclude")]
        if let s = seriesTicker { q.append(URLQueryItem(name: "series_ticker", value: s)) }
        comps.queryItems = q
        let (data, _) = try await URLSession.shared.data(from: comps.url!)
        return try JSONDecoder().decode(MarketsResponse.self, from: data).markets
            .filter { $0.status == "active" && $0.isTradable }
    }

    /// Live markets whose current ask matches the strategy's price band,
    /// most active first.
    func matches(for s: Strategy, in markets: [KalshiMarket]) -> [KalshiMarket] {
        markets.filter { m in
            guard let p = (s.side == .yes) ? m.yesAskCents : m.noAskCents else { return false }
            return abs(p - s.targetCents) <= s.band
        }.sorted { $0.volume24h > $1.volume24h }
    }

    /// Poll every 15 seconds while the screen is visible.
    func stream(seriesTicker: String?) -> AsyncStream<[KalshiMarket]> {
        AsyncStream { cont in
            let task = Task {
                while !Task.isCancelled {
                    if let m = try? await self.markets(seriesTicker: seriesTicker) { cont.yield(m) }
                    try? await Task.sleep(nanoseconds: 15_000_000_000)
                }
                cont.finish()
            }
            cont.onTermination = { _ in task.cancel() }
        }
    }
}
