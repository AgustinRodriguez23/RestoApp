import { Link, Route, Routes } from 'react-router-dom';
import { Layout, RequireAuth, RequireRole } from './components/Layout';
import { AdminRequestsPage } from './pages/AdminRequestsPage';
import { LoginPage } from './pages/LoginPage';
import { MenuPage } from './pages/MenuPage';
import { NotificationsPage } from './pages/NotificationsPage';
import { OwnerPage } from './pages/OwnerPage';
import { OwnerRequestPage } from './pages/OwnerRequestPage';
import { PaymentPage } from './pages/PaymentPage';
import { PayTabPage } from './pages/PayTabPage';
import { ReservationsPage } from './pages/ReservationsPage';
import { RestaurantFormPage } from './pages/RestaurantFormPage';
import { RestaurantPage } from './pages/RestaurantPage';
import { RestaurantsPage } from './pages/RestaurantsPage';
import { TablesPage } from './pages/TablesPage';

function NotFound() {
  return (
    <div className="grid justify-items-start gap-3">
      <h1 className="text-3xl font-bold">No encontramos esa página</h1>
      <Link to="/" className="font-semibold text-sifon-dark underline">
        Volver a los restaurantes
      </Link>
    </div>
  );
}

export function App() {
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<RestaurantsPage />} />
        <Route path="restaurantes/:id" element={<RestaurantPage />} />
        <Route path="ingresar" element={<LoginPage />} />
        {/* Sin sesión: quien escanea el QR de la mesa no necesita cuenta. La llave es el código */}
        <Route path="pagar/:code" element={<PayTabPage />} />
        <Route element={<RequireAuth />}>
          <Route path="notificaciones" element={<NotificationsPage />} />
          <Route path="reservas" element={<ReservationsPage />} />
          <Route path="reservas/:id/pagar" element={<PaymentPage />} />
          <Route path="quiero-ser-dueno" element={<OwnerRequestPage />} />
          <Route element={<RequireRole role="RESTAURANT_OWNER" />}>
            <Route path="panel" element={<OwnerPage />} />
            <Route path="panel/mesas" element={<TablesPage />} />
            <Route path="panel/restaurantes/nuevo" element={<RestaurantFormPage />} />
            <Route path="panel/restaurantes/:id" element={<RestaurantFormPage />} />
            <Route path="panel/restaurantes/:id/carta" element={<MenuPage />} />
          </Route>
          <Route element={<RequireRole role="ADMIN" />}>
            <Route path="admin/solicitudes" element={<AdminRequestsPage />} />
          </Route>
        </Route>
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
