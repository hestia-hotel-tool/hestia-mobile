import type { RoomType } from '@features/rooms/types/roomDetail.types';

export type RootStackParamList = {
  index: undefined;
  '(auth)/login': undefined;
  '(tabs)': undefined;
  'room/[roomId]': {
    room?: any;
    roomType?: RoomType;
    roomId?: string;
    initialTab?: 'Overview' | 'Tickets' | 'Checklist' | 'History';
    /** Changes when another screen sends the reader back to a tab (see CreateTicketFormScreen). */
    tabRequest?: number;
    departmentName?: string;
  };
  'assign-rooms/index': { staffId: string; staffName: string; shift: 'AM' | 'PM' };
  'chat/[chatId]': { chatId: string; chat?: import('@features/chat/components/ChatItem').ChatItemData };
  'new-chat/index': undefined;
  'create-chat-group/index': undefined;
  /** No params: the department is chosen on the form, not before it. */
  'select-ticket-location/index': undefined;
  'create-ticket-form/index': {
    departmentId?: string;
    departmentName?: string;
    roomId?: string;
    roomNumber?: string;
    guestId?: string;
    guestName?: string;
    checkIn?: string;
    checkOut?: string;
    guestCount?: number;
    vipCode?: string;
    guestImageUrl?: string;
    isPublicArea?: boolean;
    publicAreaName?: string;
    /** Opened from Room Detail → Tickets: go back there after submitting, not to the Tickets tab. */
    returnToRoom?: boolean;
    /** Tickets → Drafts: reopen this draft (see store/ticketDrafts). */
    draftId?: string;
  };
  'user-profile/index': { user: import('@features/home/types/home.types').UserProfile };
};

export type ReturnToTab =
  | '(home)/index'
  | '(rooms)/index'
  | '(chats)/index'
  | '(tickets)/index'
  | '(lost_and_found)/index'
  | '(staff)/index';

export type MainTabsParamList = {
  '(home)/index': undefined;
  '(rooms)/index': { prioritizeMyAssignedRooms?: boolean } | undefined;
  '(chats)/index': undefined;
  '(tickets)/index': undefined;
  '(lost_and_found)/index': {
    openRegisterModal?: boolean;
    returnToTab?: ReturnToTab;
    preselectedRoomId?: string;
  } | undefined;
  '(staff)/index': { returnToTab?: ReturnToTab } | undefined;
};
