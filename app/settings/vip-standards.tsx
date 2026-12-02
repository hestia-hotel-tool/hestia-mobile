import { withRouteGuard } from '@/domain/rbac';
import VipStandardsScreen from '@features/rooms/screens/VipStandardsScreen';

/**
 * Settings › VIP room standards. Under `settings` (SETTINGS_VIEW); the row
 * shows only for the hotel's named editors, and the database enforces who may
 * change the photos — anyone else who opens it sees it read-only.
 */
export default withRouteGuard(VipStandardsScreen);
