import SwiftUI

/// Tessera Health — native iOS shell.
/// Demo build: the whole app (HTML, CSS, JS, synthetic data) is bundled in `web/` and served from
/// inside the app, so it runs fully offline. No patient data is real.
/// Live build (TESSERA_LIVE_URL set): opens the hospital's deployed Tessera; see WebContainer.swift.
@main
struct TesseraHealthApp: App {
    @Environment(\.scenePhase) private var phase
    var body: some Scene {
        WindowGroup {
            ZStack {
                WebContainer()
                    .ignoresSafeArea()   // the web app handles safe areas itself (viewport-fit=cover + env())
                // Live build: cover the screen whenever the app is not in front, so patient
                // information never appears in the app switcher or its snapshot.
                if LiveConfig.url != nil && phase != .active { PrivacyCover() }
            }
            .background(Color(red: 0.008, green: 0.059, blue: 0.035))
        }
    }
}

struct PrivacyCover: View {
    var body: some View {
        ZStack {
            Color(UIColor.systemBackground).ignoresSafeArea()
            VStack(spacing: 10) {
                Image(systemName: "lock.fill").font(.system(size: 34, weight: .semibold)).foregroundStyle(Color(red: 0.06, green: 0.44, blue: 0.45))
                Text("Tessera").font(.title2.weight(.semibold))
                Text("Hidden while in the background").font(.subheadline).foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .combine)
    }
}
