import { createBrowserRouter, Navigate, Outlet } from "react-router";
import { lazy, Suspense } from "react";
import { AppProvider } from "./context/AppContext";
// R3 (owner decision): AppShell stays in the entry chunk. Lazy-loading it (option A, bb73065f) made /login faster
// but delayed the shell ~0.5 s for RETURNING users (warm cache), measured in 4 rounds. /login keeps only the
// LoginPage-chunk preload from vite.config.ts.
import { AppShell } from "./components/layout/AppShell";
// Merge note: AdminShell stays lazy (Frontend 2.0 perf, see AdminShellLazy below), so the static AdminShell import from
// feature/payment-gateways is dropped; GymOwnerShell + the V2 flag are kept as the Gym Owner side asked.
import { GymOwnerShell } from "./components/layout/gym-owner/GymOwnerShell";
import { isGymOwnerV2Enabled } from "./features/gym-owner/flag";
import { LegacyAdminRedirect } from "./components/layout/admin/LegacyAdminRedirect";
import { PageSkeleton } from "./components/layout/PageSkeleton";

// Batch 0b — admin-only shell (and its nav badges' reconciliation/finance utils) is no longer in
// every visitor's entry chunk. Same PageSkeleton fallback as the page-level Suspense.
const AdminShellLazy = lazy(() => import("./components/layout/admin/AdminShell").then((m) => ({ default: m.AdminShell })));
function AdminShell() {
  return (
    <Suspense fallback={<PageSkeleton />}>
      <AdminShellLazy />
    </Suspense>
  );
}

/**
 * Vòng 4 / Phase D2 — every page below used to be a static import (61 of them at last count),
 * so visiting ANY single route pulled the entire app's JS into one bundle. Every page in this
 * codebase is a NAMED export (verified: `grep -rl "export default" src/app/pages/` returns
 * nothing), so the `.then(m => ({ default: m.X }))` mapping is uniform — lazy() itself only
 * accepts a component that resolves as a default export, which is why every line needs it.
 * The Suspense boundary that actually shows PageSkeleton while a chunk loads lives in
 * AppShell.tsx (scoped to the content area only, so Topbar/Sidebar/BottomNav never flash) and
 * in Root below (for the pre-login routes, which have no nav chrome to protect).
 */

// Dev-only pages
const IconGalleryPage = lazy(() => import("./pages/dev/IconGalleryPage").then((m) => ({ default: m.IconGalleryPage })));
// GYM_MANAGEMENT master spec Phase 2 — component-library showcase, same "unlinked + inert
// unless DEV" convention as IconGalleryPage above.
const GymManagementKitchenSink = lazy(() =>
  import("./pages/dev/GymManagementKitchenSink").then((m) => ({ default: m.GymManagementKitchenSink })),
);

// Auth pages
const LoginPage = lazy(() => import("./pages/auth/LoginPage").then((m) => ({ default: m.LoginPage })));
const AttributionsPage = lazy(() => import("./pages/public/AttributionsPage").then((m) => ({ default: m.AttributionsPage })));
// Website công khai (thay landing Frontend 2.0 cũ): khung + các trang tải lười; code ở pages/public-site và components/public-site.
const PublicSiteLayout = lazy(() => import("./components/public-site/PublicSiteLayout").then((m) => ({ default: m.PublicSiteLayout })));
const TrainersPage = lazy(() => import("./pages/public-site/TrainersPage").then((m) => ({ default: m.TrainersPage })));
const GymsPage = lazy(() => import("./pages/public-site/GymsPage").then((m) => ({ default: m.GymsPage })));
const KnowledgePage = lazy(() => import("./pages/public-site/KnowledgePage").then((m) => ({ default: m.KnowledgePage })));
const ArticlePage = lazy(() => import("./pages/public-site/ArticlePage").then((m) => ({ default: m.ArticlePage })));
const TermsPage = lazy(() => import("./pages/public-site/LegalPage").then((m) => ({ default: m.TermsPage })));
const PrivacyPage = lazy(() => import("./pages/public-site/LegalPage").then((m) => ({ default: m.PrivacyPage })));
const PublicGymPage = lazy(() => import("./pages/public/PublicGymPage").then((m) => ({ default: m.PublicGymPage })));
const ClientGymDeepLink = lazy(() => import("./pages/public/PublicGymPage").then((m) => ({ default: m.ClientGymDeepLink })));
const RegisterPage = lazy(() => import("./pages/auth/RegisterPage").then((m) => ({ default: m.RegisterPage })));
const PartnerInviteAcceptPage = lazy(() => import("./pages/auth/PartnerInviteAcceptPage").then((m) => ({ default: m.PartnerInviteAcceptPage })));
const PartnerApplyPage = lazy(() => import("./pages/partner-application/PartnerApplyPage").then((m) => ({ default: m.PartnerApplyPage })));
const PartnerApplyVerifyPage = lazy(() => import("./pages/partner-application/PartnerApplyVerifyPage").then((m) => ({ default: m.PartnerApplyVerifyPage })));
const PartnerApplicationPage = lazy(() => import("./pages/partner-application/PartnerApplicationPage").then((m) => ({ default: m.PartnerApplicationPage })));
const PartnerPasswordResetPage = lazy(() => import("./pages/auth/PartnerPasswordResetPage").then((m) => ({ default: m.PartnerPasswordResetPage })));
const ForgotPasswordPage = lazy(() => import("./pages/auth/ForgotPasswordPage").then((m) => ({ default: m.ForgotPasswordPage })));

// Client pages
// The dashboard route renders the Obsidian dashboard (the `?classic` dev switch is gone).
const ClientDashboard = lazy(() => import("./pages/client/ObsidianDashboard").then((m) => ({ default: m.ObsidianDashboard })));
const InBodyModule = lazy(() => import("./pages/client/InBodyModule").then((m) => ({ default: m.InBodyModule })));
const NutritionPage = lazy(() => import("./pages/client/NutritionPage").then((m) => ({ default: m.NutritionPage })));
const ProfilePage = lazy(() => import("./pages/client/ProfilePage").then((m) => ({ default: m.ProfilePage })));
const OnboardingWizardPage = lazy(() => import("./pages/client/OnboardingWizardPage").then((m) => ({ default: m.OnboardingWizardPage })));
const TrainingEquipmentSettingsPage = lazy(() => import("./pages/client/TrainingEquipmentSettingsPage").then((m) => ({ default: m.TrainingEquipmentSettingsPage })));
const PTApplicationPage = lazy(() => import("./pages/client/PTApplicationPage").then((m) => ({ default: m.PTApplicationPage })));
const WalletPage = lazy(() => import("./pages/client/WalletPage").then((m) => ({ default: m.WalletPage })));
const PaymentResultPage = lazy(() => import("./pages/client/PaymentResultPage").then((m) => ({ default: m.PaymentResultPage })));
const ChatPage = lazy(() => import("./pages/client/ChatPage").then((m) => ({ default: m.ChatPage }))); // reused directly by /pt/chat (trainer workspace)
// Merged tabbed pages — each combines two previously-separate nav entries
// under one sidebar item (see TabbedPage) to shorten the nav for mobile.
const PlansPage = lazy(() => import("./pages/client/PlansPage").then((m) => ({ default: m.PlansPage })));
const TrainingPage = lazy(() => import("./pages/client/TrainingPage").then((m) => ({ default: m.TrainingPage })));
// Gymini Training Navigation Simplification (design doc §14) — TrainingCycle
// is no longer an equal top-level tab; it now has its own drill-down route,
// reached from RoadmapJourneyPage's inline current-cycle card ("Xem chi
// tiết chu kỳ"). The component itself is unchanged/not deleted.
const TrainingCyclePage = lazy(() => import("./pages/client/TrainingCyclePage").then((m) => ({ default: m.TrainingCyclePage })));
const ServicesPage = lazy(() => import("./pages/client/ServicesPage").then((m) => ({ default: m.ServicesPage })));
// AI Coach moved out of the Chat page's tabs — it's now a global floating
// panel (AICoachFloatingButton/Panel, mounted in AppShell). This route
// stays as the direct full-page fallback for deep links (background
// AI-task notifications, Topbar.tsx's navigate(task.link) — see
// pendingAiTasks.ts) that expect /client/ai-coach to land somewhere real.
const AICoachPage = lazy(() => import("./pages/client/AICoachPage").then((m) => ({ default: m.AICoachPage })));
const PersonalizedServiceOrderPage = lazy(() => import("./pages/client/PersonalizedServiceOrderPage").then((m) => ({ default: m.PersonalizedServiceOrderPage })));
const ImportWorkoutsPage = lazy(() => import("./pages/client/ImportWorkoutsPage").then((m) => ({ default: m.ImportWorkoutsPage })));
const ExportDataPage = lazy(() => import("./pages/client/ExportDataPage").then((m) => ({ default: m.ExportDataPage })));
const TemplatesPage = lazy(() => import("./pages/client/TemplatesPage").then((m) => ({ default: m.TemplatesPage })));
const MuscleHeatmapPage = lazy(() => import("./pages/client/MuscleHeatmapPage").then((m) => ({ default: m.MuscleHeatmapPage })));
const ActivityHeatmapPage = lazy(() => import("./pages/client/ActivityHeatmapPage").then((m) => ({ default: m.ActivityHeatmapPage })));
const ExerciseProgressChartPage = lazy(() => import("./pages/client/ExerciseProgressChartPage").then((m) => ({ default: m.ExerciseProgressChartPage })));
const NotificationPreferencesPage = lazy(() => import("./pages/client/NotificationPreferencesPage").then((m) => ({ default: m.NotificationPreferencesPage })));
const AIPlanPage = lazy(() => import("./pages/client/AIPlanPage").then((m) => ({ default: m.AIPlanPage })));
const SettingsPage = lazy(() => import("./pages/client/settings/SettingsPage").then((m) => ({ default: m.SettingsPage })));
const LibraryPage = lazy(() => import("./pages/client/library/LibraryPage").then((m) => ({ default: m.LibraryPage })));
const GlobalSearchPage = lazy(() => import("./pages/client/library/GlobalSearchPage").then((m) => ({ default: m.GlobalSearchPage })));
const ExerciseLibraryPage = lazy(() => import("./pages/client/library/ExerciseLibraryPage").then((m) => ({ default: m.ExerciseLibraryPage })));
const ExerciseDetailPage = lazy(() => import("./pages/client/library/ExerciseDetailPage").then((m) => ({ default: m.ExerciseDetailPage })));
const FoodLibraryPage = lazy(() => import("./pages/client/library/FoodLibraryPage").then((m) => ({ default: m.FoodLibraryPage })));
const FoodDetailPage = lazy(() => import("./pages/client/library/FoodDetailPage").then((m) => ({ default: m.FoodDetailPage })));
const NutritionKnowledgePage = lazy(() => import("./pages/client/library/NutritionKnowledgePage").then((m) => ({ default: m.NutritionKnowledgePage })));
const NutritionArticlePage = lazy(() => import("./pages/client/library/NutritionArticlePage").then((m) => ({ default: m.NutritionArticlePage })));
const MuscleLibraryPage = lazy(() => import("./pages/client/library/MuscleLibraryPage").then((m) => ({ default: m.MuscleLibraryPage })));
const MuscleDetailPage = lazy(() => import("./pages/client/library/MuscleDetailPage").then((m) => ({ default: m.MuscleDetailPage })));

// PT pages
const PTDashboard = lazy(() => import("./pages/pt/PTDashboard").then((m) => ({ default: m.PTDashboard })));
const PTClientList = lazy(() => import("./pages/pt/PTClientList").then((m) => ({ default: m.PTClientList })));
const PTClientDetail = lazy(() => import("./pages/pt/PTClientDetail").then((m) => ({ default: m.PTClientDetail })));
const PTContractsPage = lazy(() => import("./pages/pt/PTContractsPage").then((m) => ({ default: m.PTContractsPage })));
const PlanReviewPage = lazy(() => import("./pages/pt/PlanReviewPage").then((m) => ({ default: m.PlanReviewPage })));
// Workout Plan Review & Approval (client → PT) inbox — separate from the legacy AI-plan review page above.
const PlanReviewInboxPage = lazy(() => import("./pages/pt/PlanReviewInboxPage").then((m) => ({ default: m.PlanReviewInboxPage })));
const PTSchedulePage = lazy(() => import("./pages/pt/PTSchedulePage").then((m) => ({ default: m.PTSchedulePage })));
const PTProfilePage = lazy(() => import("./pages/pt/PTProfilePage").then((m) => ({ default: m.PTProfilePage })));
const PTWalletPage = lazy(() => import("./pages/pt/PTWalletPage").then((m) => ({ default: m.PTWalletPage })));
const PTServiceOrderPage = lazy(() => import("./pages/pt/PTServiceOrderPage").then((m) => ({ default: m.PTServiceOrderPage })));
// Listing Management D1 - the trainer's public listing (profile text, packages, photos) edited as a draft and sent for review.
const PTListingPage = lazy(() => import("./pages/pt/PTListingPage").then((m) => ({ default: m.PTListingPage })));

// Gym owner pages
const GymOwnerDashboard = lazy(() => import("./pages/gym-owner/GymOwnerDashboard").then((m) => ({ default: m.GymOwnerDashboard })));
const TodayPage = lazy(() => import("./features/gym-owner/today/TodayPage").then((m) => ({ default: m.TodayPage })));
const BranchesPage = lazy(() => import("./features/gym-owner/branches/BranchesPage").then((m) => ({ default: m.BranchesPage })));
const BranchDetailPage = lazy(() => import("./features/gym-owner/branches/BranchDetailPage").then((m) => ({ default: m.BranchDetailPage })));
const MembersPage = lazy(() => import("./features/gym-owner/members/MembersPage").then((m) => ({ default: m.MembersPage })));
const PartnersPage = lazy(() => import("./features/gym-owner/partners/PartnersPage").then((m) => ({ default: m.PartnersPage })));
const FinancePage = lazy(() => import("./features/gym-owner/finance/FinancePage").then((m) => ({ default: m.FinancePage })));
const V2FrontDeskPage = lazy(() => import("./features/gym-owner/front-desk/FrontDeskPage").then((m) => ({ default: m.FrontDeskPage })));
const CasesPage = lazy(() => import("./features/gym-owner/cases/CasesPage").then((m) => ({ default: m.CasesPage })));
const BrandPage = lazy(() => import("./features/gym-owner/brand/BrandPage").then((m) => ({ default: m.BrandPage })));
const GymOwnerProfileV2Page = lazy(() => import("./features/gym-owner/profile/ProfilePage").then((m) => ({ default: m.ProfilePage })));
const ListingsEntryPage = lazy(() => import("./features/gym-owner/branches/ListingsEntryPage").then((m) => ({ default: m.ListingsEntryPage })));
const MyGymsPage = lazy(() => import("./pages/gym-owner/MyGymsPage").then((m) => ({ default: m.MyGymsPage })));
const GymOwnerProfilePage = lazy(() => import("./pages/gym-owner/GymOwnerProfilePage").then((m) => ({ default: m.GymOwnerProfilePage })));
const GymListingsPage = lazy(() => import("./pages/gym-owner/GymListingsPage").then((m) => ({ default: m.GymListingsPage })));
const GymManagePage = lazy(() => import("./pages/gym-owner/GymManagePage").then((m) => ({ default: m.GymManagePage })));
// GYM_BRANCH_FORM_SPEC.md, Phase 1 — new "Add Branch" wizard shell, not yet the primary
// creation path (see AddBranchWizardPage.tsx's own doc comment for why).
const AddBranchWizardPage = lazy(() => import("./pages/gym-owner/AddBranchWizardPage").then((m) => ({ default: m.AddBranchWizardPage })));
const GymPlansPage = lazy(() => import("./pages/gym-owner/GymPlansPage").then((m) => ({ default: m.GymPlansPage })));
const GymCollaborationsPage = lazy(() => import("./pages/gym-owner/GymCollaborationsPage").then((m) => ({ default: m.GymCollaborationsPage })));
const ManageManagersPage = lazy(() => import("./pages/gym-owner/ManageManagersPage").then((m) => ({ default: m.ManageManagersPage })));
const FrontDeskPage = lazy(() => import("./pages/gym-owner/FrontDeskPage").then((m) => ({ default: m.FrontDeskPage })));
const GymFinancePage = lazy(() => import("./pages/gym-owner/GymFinancePage").then((m) => ({ default: m.GymFinancePage })));
const GymComplaintCasesPage = lazy(() => import("./pages/gym-owner/GymComplaintCasesPage").then((m) => ({ default: m.GymComplaintCasesPage })));
const GymComplaintCasePage = lazy(() => import("./pages/gym-owner/GymComplaintCasesPage").then((m) => ({ default: m.GymComplaintCasePage })));

// Admin pages
const AdminDashboard = lazy(() => import("./pages/admin/AdminDashboard").then((m) => ({ default: m.AdminDashboard })));
const UserManagement = lazy(() => import("./pages/admin/UserManagement").then((m) => ({ default: m.UserManagement })));
const PTManagement = lazy(() => import("./pages/admin/PTManagement").then((m) => ({ default: m.PTManagement })));
const MarketplaceModeration = lazy(() => import("./pages/admin/MarketplaceModeration").then((m) => ({ default: m.MarketplaceModeration })));
const AdminExerciseReview = lazy(() => import("./pages/admin/AdminExerciseReview").then((m) => ({ default: m.AdminExerciseReview })));
const AdminCatalogQuality = lazy(() => import("./pages/admin/AdminCatalogQuality").then((m) => ({ default: m.AdminCatalogQuality })));
const SystemMonitoring = lazy(() => import("./pages/admin/SystemMonitoring").then((m) => ({ default: m.SystemMonitoring })));
const AdminAIObservability = lazy(() => import("./pages/admin/AdminAIObservability").then((m) => ({ default: m.AdminAIObservability })));
const AdminDisputes = lazy(() => import("./pages/admin/AdminDisputes").then((m) => ({ default: m.AdminDisputes })));
const AdminDisputeCasePage = lazy(() => import("./pages/admin/disputes/workspace/AdminDisputeCasePage").then((m) => ({ default: m.AdminDisputeCasePage })));
const MyDisputesPage = lazy(() => import("./pages/disputes/MyDisputesPage").then((m) => ({ default: m.MyDisputesPage })));
const DisputeCasePartyPage = lazy(() => import("./pages/disputes/DisputeCasePartyPage").then((m) => ({ default: m.DisputeCasePartyPage })));
const AdminGymModeration = lazy(() => import("./pages/admin/AdminGymModeration").then((m) => ({ default: m.AdminGymModeration })));
const AdminPartnersPage = lazy(() => import("./pages/admin/AdminPartnersPage").then((m) => ({ default: m.AdminPartnersPage })));
const AdminGymManagementOverview = lazy(() =>
  import("./pages/admin/AdminGymManagementOverview").then((m) => ({ default: m.AdminGymManagementOverview })),
);
const AdminComplaintsPage = lazy(() => import("./pages/admin/AdminComplaintsPage").then((m) => ({ default: m.AdminComplaintsPage })));
const AdminComplaintCasePage = lazy(() => import("./pages/admin/complaints/AdminComplaintCasePage").then((m) => ({ default: m.AdminComplaintCasePage })));
const MyGymComplaintCasesPage = lazy(() => import("./pages/complaints/MyGymComplaintCasesPage").then((m) => ({ default: m.MyGymComplaintCasesPage })));
const MyGymComplaintCasePage = lazy(() => import("./pages/complaints/MyGymComplaintCasesPage").then((m) => ({ default: m.MyGymComplaintCasePage })));
const AdminFinancePage = lazy(() => import("./pages/admin/AdminFinancePage").then((m) => ({ default: m.AdminFinancePage })));
// Finance level-2 tabs (each a route; rendered inside AdminFinancePage's <Outlet/>).
const AdminFinanceOverviewTab = lazy(() => import("./pages/admin/AdminFinanceOverviewTab").then((m) => ({ default: m.AdminFinanceOverviewTab })));
const AdminReconciliationPanel = lazy(() => import("./pages/admin/AdminReconciliationPanel").then((m) => ({ default: m.AdminReconciliationPanel })));
const AdminTransactions = lazy(() => import("./pages/admin/AdminTransactions").then((m) => ({ default: m.AdminTransactions })));
const AdminWallets = lazy(() => import("./pages/admin/finance/wallets/AdminWallets").then((m) => ({ default: m.AdminWallets })));
const AdminWithdrawals = lazy(() => import("./pages/admin/AdminWithdrawals").then((m) => ({ default: m.AdminWithdrawals })));
const PTServiceRefunds = lazy(() => import("./pages/admin/PTServiceRefunds").then((m) => ({ default: m.PTServiceRefunds })));
// Listing Management D1 - PT + branch listing revisions, amenity catalogue and proposals.
const AdminListingsPage = lazy(() => import("./pages/admin/AdminListingsPage").then((m) => ({ default: m.AdminListingsPage })));

import { Toaster } from "sonner";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouteErrorBoundary } from "./components/RouteErrorBoundary";
import { RequireRole } from "./components/RequireRole";
import { RequireOnboarding } from "./components/RequireOnboarding";
import { RequireStaffFeature } from "./components/RequireStaffFeature";
import { RequirePartnerApplicant, RequireApprovedPartner } from "./components/RequirePartnerApplicant";
import { RootRedirect } from "./components/RootRedirect";
import { CallProvider } from "./context/CallContext";
import { SocketProvider } from "./context/SocketContext";
import { PwaUpdatePrompt } from "./pwa/PwaUpdatePrompt";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Avoid repeated retries for auth/client-side errors that only slow initial render.
      retry: (failureCount, error: any) => {
        const status = error?.response?.status;
        if (typeof status === "number" && status < 500) return false;
        return failureCount < 1;
      },
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      staleTime: 30_000,
      gcTime: 5 * 60_000,
    },
  },
});

/** Root layout — provides AppContext to the entire router tree */
function Root() {
  return (
    <QueryClientProvider client={queryClient}>
      <AppProvider>
        <SocketProvider>
          <CallProvider>
            <Toaster position="top-center" expand={false} richColors />
            <PwaUpdatePrompt />
            {/* Vòng 4 / Phase D2 — /login and /register are lazy now too; Root has no nav
                chrome of its own (that only exists inside AppShell, per role), so wrapping the
                whole Outlet here is already "content area only". */}
            <Suspense fallback={<PageSkeleton />}>
              <Outlet />
            </Suspense>
          </CallProvider>
        </SocketProvider>
      </AppProvider>
    </QueryClientProvider>
  );
}

export const router = createBrowserRouter([
  {
    // Root wraps everything so AppProvider is always in context
    path: "/",
    Component: Root,
    errorElement: <RouteErrorBoundary />,
    children: [
      // "/" — see RootRedirect: a guest sees the public home page, a signed-in user goes to their workspace.
      { index: true, element: <RootRedirect /> },
      { path: "login", Component: LoginPage },
      { path: "attributions", Component: AttributionsPage },
      // The old Frontend 2.0 landing lived here; the public site now owns "/" (canonical URL), so keep old links/bookmarks working.
      { path: "gioi-thieu", element: <Navigate to="/" replace /> },
      // Public website (guests and signed-in users can both view): shared header/footer layout, pathless.
      {
        Component: PublicSiteLayout,
        children: [
          { path: "huan-luyen-vien", Component: TrainersPage },
          { path: "phong-gym", Component: GymsPage },
          { path: "kien-thuc", Component: KnowledgePage },
          { path: "kien-thuc/:slug", Component: ArticlePage },
          { path: "dieu-khoan", Component: TermsPage },
          { path: "quyen-rieng-tu", Component: PrivacyPage },
        ],
      },
      // Liên kết chia sẻ của chi tiết phòng gym (nút Chia sẻ): khách → /login rồi quay lại chi tiết; đã đăng nhập → chi tiết ngay.
      { path: "gyms/:id", Component: PublicGymPage },
      { path: "register", Component: RegisterPage },
      { path: "partner/invite/:token", Component: PartnerInviteAcceptPage },
      // Đăng ký đối tác tự phục vụ: công khai (chưa có tài khoản) → vùng ứng viên (đã đăng nhập, chưa được duyệt).
      { path: "partner/apply", Component: PartnerApplyPage },
      { path: "partner/apply/verify", Component: PartnerApplyVerifyPage },
      {
        path: "partner/application",
        element: (
          <RequireRole allow={["gym_owner"]}>
            <RequirePartnerApplicant>
              <PartnerApplicationPage />
            </RequirePartnerApplicant>
          </RequireRole>
        ),
      },
      { path: "dat-lai-mat-khau/:token", Component: PartnerPasswordResetPage },
      { path: "quen-mat-khau", Component: ForgotPasswordPage },
      // Dev-only Gymini icon system review page (spec: docs/features/GYMINI_ICON_SYSTEM_
      // IMPLEMENTATION_REPORT.md §20). Deliberately not linked from Sidebar/BottomNav/Topbar —
      // reachable only by typing the URL — and the page component itself renders nothing
      // unless import.meta.env.DEV, so it's inert even if this route ships in a prod bundle.
      { path: "dev/icons", Component: IconGalleryPage },
      { path: "dev/gym-management-kitchen-sink", Component: GymManagementKitchenSink },

      // ── Client workspace ────────────────────────────────────────────────
      {
        path: "client",
        element: (
          // "Một tài khoản, nhiều vai trò": a PT keeps full access to their own
          // personal client-side experience (InBody, workouts, nutrition, ...) via the
          // activeView toggle already built into Sidebar/Topbar/BottomNav — this guard
          // must allow "pt" through too, or that toggle leads straight into this 403
          // regardless of activeView. RequireOnboarding already anticipated this (it
          // explicitly no-ops for any role !== "client"); this was the one guard that
          // hadn't been updated to match.
          <RequireRole allow={["client", "pt"]}>
            <RequireOnboarding>
              <AppShell />
            </RequireOnboarding>
          </RequireRole>
        ),
        children: [
          { index: true, element: <Navigate to="/client/dashboard" replace /> },
          { path: "onboarding", Component: OnboardingWizardPage },
          { path: "training-equipment", Component: TrainingEquipmentSettingsPage },
          { path: "import-workouts", Component: ImportWorkoutsPage },
          { path: "export-data", Component: ExportDataPage },
          { path: "templates", Component: TemplatesPage },
          { path: "muscle-heatmap", Component: MuscleHeatmapPage },
          { path: "activity-heatmap", Component: ActivityHeatmapPage },
          { path: "exercise-progress/:exerciseId", Component: ExerciseProgressChartPage },
          { path: "notification-preferences", Component: NotificationPreferencesPage },
          { path: "settings", Component: SettingsPage },
          { path: "ai-plan", Component: AIPlanPage },
          { path: "library", Component: LibraryPage },
          { path: "search", Component: GlobalSearchPage },
          { path: "exercises", Component: ExerciseLibraryPage },
          { path: "exercises/:id", Component: ExerciseDetailPage },
          { path: "foods", Component: FoodLibraryPage },
          { path: "foods/:id", Component: FoodDetailPage },
          { path: "learn/nutrition", Component: NutritionKnowledgePage },
          { path: "learn/nutrition/:slug", Component: NutritionArticlePage },
          { path: "muscles", Component: MuscleLibraryPage },
          { path: "muscles/:id", Component: MuscleDetailPage },
          { path: "dashboard", Component: ClientDashboard },
          { path: "inbody", Component: InBodyModule },
          { path: "plans", Component: PlansPage },
          { path: "marketplace-orders/:id", Component: PersonalizedServiceOrderPage },
          { path: "services", Component: ServicesPage },
          { path: "contracts", Component: ServicesPage },
          { path: "chat", Component: ChatPage },
          { path: "booking", Component: ServicesPage },
          { path: "workout", Component: TrainingPage },
          { path: "workout/cycle", Component: TrainingCyclePage },
          { path: "nutrition", Component: NutritionPage },
          { path: "coaches", Component: ServicesPage },
          { path: "ai-coach", Component: AICoachPage },
          { path: "profile", Component: ProfilePage },
          { path: "pt-application", Component: PTApplicationPage },
          { path: "wallet", Component: WalletPage },
          { path: "payments/result", Component: PaymentResultPage },
          { path: "gyms", Component: ServicesPage },
          // Chi tiết phòng gym mở bằng modal ngay trên trang tìm kiếm (GymDetailModal, cùng khuôn
          // mẫu 3 tab với tìm PT). Đường dẫn này chuyển sang /client/gyms?gym=:id để liên kết sâu
          // (bookmark, dán tay) vẫn mở đúng chi tiết thay vì rơi về danh sách.
          { path: "gyms/:id", Component: ClientGymDeepLink },
          { path: "gym-memberships", Component: ServicesPage },
        ],
      },

      // ── Khiếu nại của tôi (M12): hồ sơ tranh chấp buổi tập mà khách / PT là một bên. Cùng vỏ AppShell và cùng cổng vai trò với /client,
      //    nhưng KHÔNG qua cổng thiết lập hồ sơ tập luyện (INT-11, đã duyệt 05/11): một bên của vụ việc phải xem được hồ sơ của mình ngay. ──
      {
        path: "disputes",
        element: (
          <RequireRole allow={["client", "pt"]}>
            <AppShell />
          </RequireRole>
        ),
        children: [
          { index: true, Component: MyDisputesPage },
          { path: ":caseId", Component: DisputeCasePartyPage },
        ],
      },
      {
        path: "complaint-cases",
        // Same as /disputes: a member reads their complaint case without the training-profile setup gate (INT-11).
        element: <RequireRole allow={["client", "pt"]}><AppShell /></RequireRole>,
        children: [
          { index: true, Component: MyGymComplaintCasesPage },
          { path: ":caseId", Component: MyGymComplaintCasePage },
        ],
      },

      // ── PT workspace ─────────────────────────────────────────────────────
      {
        path: "pt",
        element: (
          <RequireRole allow={["pt"]}>
            <AppShell />
          </RequireRole>
        ),
        children: [
          { index: true, element: <Navigate to="/pt/dashboard" replace /> },
          { path: "dashboard", Component: PTDashboard },
          { path: "clients", Component: PTClientList },
          { path: "clients/:id", Component: PTClientDetail },
          { path: "contracts", Component: PTContractsPage },
          { path: "plans", Component: PlanReviewPage },
          { path: "plan-reviews", Component: PlanReviewInboxPage },
          { path: "service-orders/:id", Component: PTServiceOrderPage },
          { path: "schedule", Component: PTSchedulePage },
          { path: "profile", Component: PTProfilePage },
          { path: "listing", Component: PTListingPage },
          { path: "chat", Component: ChatPage },
          { path: "wallet", Component: PTWalletPage },
          { path: "ai-plan", Component: AIPlanPage },
        ],
      },

      // ── Gym owner workspace ──────────────────────────────────────────────
      {
        path: "gym-owner",
        element: (
          <RequireRole allow={["gym_owner"]}>
            <RequireApprovedPartner>
              {/* VITE_GYM_OWNER_V2 (default off): the redesigned shell. Same guards, same child routes/pages. */}
              {isGymOwnerV2Enabled() ? <GymOwnerShell /> : <AppShell />}
            </RequireApprovedPartner>
          </RequireRole>
        ),
        children: [
          // D15 — mỗi trang khai báo vai trò nội bộ được vào (RequireStaffFeature); lễ tân/kế toán được đẩy về
          // trang chủ riêng. Chỉ là chặn UX — backend gym-service là cổng thật.
          { index: true, element: <Navigate to="/gym-owner/dashboard" replace /> },
          { path: "dashboard", element: <RequireStaffFeature feature="dashboard">{isGymOwnerV2Enabled() ? <TodayPage /> : <GymOwnerDashboard />}</RequireStaffFeature> },
          { path: "gyms", element: <RequireStaffFeature feature="gyms">{isGymOwnerV2Enabled() ? <BranchesPage /> : <MyGymsPage />}</RequireStaffFeature> },
          { path: "gyms/wizard/:id?", element: <RequireStaffFeature feature="gymWizard"><AddBranchWizardPage /></RequireStaffFeature> },
          { path: "gyms/:id", element: <RequireStaffFeature feature="gymManage">{isGymOwnerV2Enabled() ? <BranchDetailPage /> : <GymManagePage />}</RequireStaffFeature> },
          { path: "listings", element: <RequireStaffFeature feature="listings">{isGymOwnerV2Enabled() ? <ListingsEntryPage /> : <GymListingsPage />}</RequireStaffFeature> },
          // Flag off: this URL does not exist (legacy behaviour unchanged).
          ...(isGymOwnerV2Enabled() ? [{ path: "members", element: <RequireStaffFeature feature="members"><MembersPage /></RequireStaffFeature> }] : []),
          // Flag on: plans live in the Gói tab of Hội viên & gói (same URL keeps working as a redirect). Flag off: the legacy page, same guard.
          isGymOwnerV2Enabled()
            ? { path: "plans", element: <RequireStaffFeature feature="members"><Navigate to="/gym-owner/members?tab=plans" replace /></RequireStaffFeature> }
            : { path: "plans", element: <RequireStaffFeature feature="plans"><GymPlansPage /></RequireStaffFeature> },
          // G4: flag on = Đối tác PT by role (owner agreements, manager PT check-ins, accountant commission) behind the V2-only "partners" guard.
          // Flag off = the legacy page behind the unchanged owner-only "collaborations" guard (no extra role gets in).
          isGymOwnerV2Enabled()
            ? { path: "collaborations", element: <RequireStaffFeature feature="partners"><PartnersPage /></RequireStaffFeature> }
            : { path: "collaborations", element: <RequireStaffFeature feature="collaborations"><GymCollaborationsPage /></RequireStaffFeature> },
          // G6: flag on = Thương hiệu & nhân sự (`/brand`, tabs Thông tin thương hiệu | Nhân sự). `/managers` keeps working: same owner-only guard, then
          // a redirect to `/brand?tab=staff`. `/brand` itself is V2-only (flag off: the URL does not exist) and is open to brand.view holders (O, M, A).
          ...(isGymOwnerV2Enabled() ? [{ path: "brand", element: <RequireStaffFeature feature="brand"><BrandPage /></RequireStaffFeature> }] : []),
          isGymOwnerV2Enabled()
            ? { path: "managers", element: <RequireStaffFeature feature="staff"><Navigate to="/gym-owner/brand?tab=staff" replace /></RequireStaffFeature> }
            : { path: "managers", element: <RequireStaffFeature feature="staff"><ManageManagersPage /></RequireStaffFeature> },
          { path: "front-desk", element: <RequireStaffFeature feature="frontDesk">{isGymOwnerV2Enabled() ? <V2FrontDeskPage /> : <FrontDeskPage />}</RequireStaffFeature> },
          { path: "finance", element: <RequireStaffFeature feature="finance">{isGymOwnerV2Enabled() ? <FinancePage /> : <GymFinancePage />}</RequireStaffFeature> },
          // ND-07: hồ sơ khiếu nại về chi nhánh — chủ và quản lý (đúng chi nhánh được giao) giải trình + gửi bằng chứng.
          // G6: flag on = ONE route object for the list and `:caseId` (the case opens in a drawer over the list, so opening / closing it does not remount
          // the page or read the list again). Flag off = the two legacy pages, unchanged.
          ...(isGymOwnerV2Enabled()
            ? [{ path: "complaint-cases/:caseId?", element: <RequireStaffFeature feature="complaintCases"><CasesPage /></RequireStaffFeature> }]
            : [{ path: "complaint-cases", element: <RequireStaffFeature feature="complaintCases"><GymComplaintCasesPage /></RequireStaffFeature> }]),
          ...(isGymOwnerV2Enabled() ? [] : [{ path: "complaint-cases/:caseId", element: <RequireStaffFeature feature="complaintCases"><GymComplaintCasePage /></RequireStaffFeature> }]),
          { path: "profile", element: <RequireStaffFeature feature="profile">{isGymOwnerV2Enabled() ? <GymOwnerProfileV2Page /> : <GymOwnerProfilePage />}</RequireStaffFeature> },
        ],
      },

      // ── Admin workspace ──────────────────────────────────────────────────
      {
        path: "admin",
        element: (
          <RequireRole allow={["admin"]}>
            <AdminShell />
          </RequireRole>
        ),
        children: [
          { index: true, element: <Navigate to="/admin/dashboard" replace /> },
          { path: "dashboard", Component: AdminDashboard },
          { path: "users", Component: UserManagement },
          { path: "pts", Component: PTManagement },
          { path: "marketplace", Component: MarketplaceModeration },
          { path: "exercise-review", Component: AdminExerciseReview },
          { path: "catalog-quality", Component: AdminCatalogQuality },
          // Tài chính: mỗi tab cấp 2 là một route. `?tab=` cũ được AdminFinancePage chuyển hướng
          // (giữ query khác) — xem components/layout/admin/adminRedirects.ts.
          {
            path: "finance",
            Component: AdminFinancePage,
            children: [
              { index: true, Component: AdminFinanceOverviewTab },
              { path: "reconciliation", Component: AdminReconciliationPanel },
              { path: "transactions", Component: AdminTransactions },
              { path: "wallets", Component: AdminWallets },
              { path: "withdrawals", Component: AdminWithdrawals },
              { path: "refunds", Component: PTServiceRefunds },
              // Đường dẫn con không tồn tại → Tổng quan, không 404.
              { path: "*", element: <Navigate to="/admin/finance" replace /> },
            ],
          },
          // Giữ 2 đường dẫn cũ (đã gom vào Tài chính) dưới dạng redirect, giữ query + hash,
          // để không vỡ bookmark/liên kết cũ.
          { path: "pt-service-refunds", Component: LegacyAdminRedirect },
          { path: "withdrawals", Component: LegacyAdminRedirect },
          { path: "system", Component: SystemMonitoring },
          { path: "disputes", Component: AdminDisputes },
          { path: "disputes/:caseId", Component: AdminDisputeCasePage },
          { path: "gym-management", Component: AdminGymManagementOverview },
          { path: "gyms", Component: AdminGymModeration },
          { path: "partners", Component: AdminPartnersPage },
          { path: "listings", Component: AdminListingsPage },
          { path: "complaints", Component: AdminComplaintsPage },
          { path: "complaints/cases/:caseId", Component: AdminComplaintCasePage },
          { path: "ai-observability", Component: AdminAIObservability },
        ],
      },
    ],
  },
]);
