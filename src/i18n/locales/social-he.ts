import { socialPostHe } from "./social-post-he";

export const socialHe = {
  title: "חברתי",
  following: "במעקב",
  discover: "גילוי",
  bookmarks: "סימניות",
  search: "חיפוש",
  notifications: "התראות",
  library: "פידים ורשימות",
  profile: "פרופיל",
  myProfile: "הפרופיל הציבורי שלך",
  thread: "שרשור",
  offline: "אין חיבור לאינטרנט. מוצגים פוסטים שמורים.",
  partial: "ייתכן שחלק מהפוסטים חסרים בזמן שהממסרים מתעדכנים.",
  unavailable: "הפיד שלך אינו זמין כרגע.",
  sensitive: "פוסט רגיש",
  newPosts_one: "פוסט חדש אחד{{more}}",
  newPosts_two: "שני פוסטים חדשים{{more}}",
  newPosts_other: "{{count}}{{more}} פוסטים חדשים",
  newReplies_one: "תגובה חדשה אחת{{more}}",
  newReplies_two: "שתי תגובות חדשות{{more}}",
  newReplies_other: "{{count}}{{more}} תגובות חדשות",
  reviewUpdates: "הצגת עדכונים בפיד",
  missingAncestry: "חלק מהפוסטים הקודמים בשרשור אינם זמינים.",
  previous: "טעינת פוסטים קודמים",
  previousFeedPage: "טעינת פוסטים שמורים חדשים יותר",
  loadMore: "טעינת פוסטים נוספים",
  retry: "ניסיון חוזר",
  commandUnavailable: "לא ניתן לעדכן את הפיד. כדאי לנסות שוב.",
  viewConversation: "הצגת השרשור המלא",
  openLink: "פתיחת קישור חיצוני",
  cancel: "ביטול",
  emptyStates: {
    following: {
      title: "הפיד שלך מתחיל כאן",
      detail: "כאן יופיעו פוסטים של אנשים שבמעקב שלך.",
    },
    discover: {
      title: "עדיין אין מה לגלות",
      detail: "אפשר לעיין בפידים וברשימות ציבוריים או לחפש אנשים ונושאים.",
    },
    bookmarks: {
      title: "אין עדיין סימניות",
      detail: "כאן יופיעו פוסטים שנשמרו ברשימת הסימניות הציבורית שלך.",
    },
    privateBookmarks: {
      title: "אין עדיין סימניות פרטיות",
      detail: "כאן יופיעו הסימניות הפרטיות שלך כשהן יהיו זמינות.",
    },
    search: {
      title: "מה תרצה למצוא?",
      detail: "אפשר לחפש פוסטים, אנשים, תגיות או כתובות Nostr.",
    },
    noResults: {
      title: "לא נמצאו תוצאות",
      detail: "אפשר לנסות חיפוש אחר. התוצאות תלויות במידע הזמין ל־Boop.",
    },
    notifications: {
      title: "הכול מעודכן",
      detail: "כאן יופיעו אזכורים, תגובות ומעקבים חדשים.",
    },
    profile: {
      title: "אין פוסטים להצגה",
      detail: "כאן יופיעו הפוסטים הציבוריים של הפרופיל כשהם יהיו זמינים.",
    },
    thread: {
      title: "הפוסט אינו זמין",
      detail: "ייתכן שהפוסט הוסר או שהוא אינו נמצא בממסרים הזמינים ל־Boop.",
    },
    replies: {
      title: "אין תגובות להצגה",
      detail: "תגובות מהממסרים הזמינים יופיעו מתחת לפוסט הזה.",
    },
    library: {
      title: "לא נמצאו פידים או רשימות",
      detail: "רשימות ציבוריות וממסרים זמינים לקריאה יופיעו כאן.",
    },
    list: {
      title: "אין פוסטים ברשימה הזו",
      detail: "כאן יופיעו פוסטים של אנשים ברשימה כשהם יהיו זמינים.",
    },
    hashtag: {
      title: "אין פוסטים עם התגית הזו",
      detail: "אפשר לחפש נושא דומה.",
    },
    relay: {
      title: "אין פוסטים מהממסר הזה",
      detail: "אפשר למשוך לרענון או לבחור ממסר אחר בפידים ורשימות.",
    },
    unavailable: {
      title: "לא ניתן לטעון את העמוד",
      detail: "אפשר לנסות שוב כשיהיה חיבור זמין.",
    },
  },
  ...socialPostHe,
};
