export const guardianEn = {
  guardianAngel: "Guardian Angel",
  guardianDescription: "Check links and files offline.",
  guardianNotice:
    "Checks work offline. Links and files stay on this device. File identification cannot detect malware.",
  guardianLinks: "Link protection",
  guardianLinksDetail:
    "Check addresses for lookalike domains, hidden characters and misleading labels.",
  guardianFiles: "File protection",
  guardianFilesDetail:
    "Identify local files with Magika. Hide automatic previews until the file is identified and no warnings are found.",
  guardianMode: "Magika prediction mode",
  guardianModeHelp:
    "Lower thresholds can suggest more types. Uncertain results still hide previews.",
  guardianHigh: "High confidence",
  guardianMedium: "Medium confidence",
  guardianBest: "Best guess",
  guardianLinkNote: "This check can miss threats.",
  guardianFileNote:
    "Magika identifies file types. It cannot tell whether a file contains malware.",
  linkMalformed: "The address is malformed or incomplete.",
  linkLocal: "This address may point to a local device.",
  linkComplex: "The address is unusually long or has many subdomains.",
  linkMixedScripts: "A domain label mixes writing systems.",
  linkConfusable: "Characters in the domain resemble other letters or numbers.",
  linkImpersonation:
    "The address uses another site’s name inside a different domain.",
  linkSimilarDomain: "This domain closely resembles a familiar site’s address.",
  linkInvisible: "The link contains hidden or direction-changing characters.",
  linkObfuscated: "Unusual encoding or separators may hide the destination.",
  linkUnencrypted: "HTTP does not encrypt this connection.",
  linkLabelMismatch: "The displayed text suggests a different destination.",
  linkDangerousScheme:
    "This protocol can invoke code, local files, or app actions.",
  linkOtherScheme:
    "This link uses a non-web protocol. Check which app will handle it.",
  linkCredentials: "Text before the @ sign can disguise the actual host.",
  linkPort: "The destination uses a nonstandard port.",
  linkAddress: "The destination is an IP address rather than a domain name.",
  linkRedirect:
    "The address contains a link to a different site and may redirect there.",
  fileUnidentified: "The file type could not be identified.",
  fileUnavailable: "The local file could not be checked.",
  fileUnverified:
    "The file must finish downloading before its contents can be checked.",
  fileMimeMismatch: "The contents differ from the declared file type.",
  fileExtensionMismatch: "The filename extension does not match the contents.",
  fileDangerousExtension:
    "This extension can be used to run software or commands.",
  fileDoubleExtension: "Multiple extensions may disguise the file type.",
  fileSuspiciousName:
    "Unusual spacing or characters may disguise the filename.",
  fileInvisible:
    "The filename contains hidden or direction-changing characters.",
  fileExecutable: "The file contains executable software.",
  fileScript: "The file appears to contain a script.",
  fileActiveContent: "This format can contain active content.",
  fileAmbiguous: "The contents match more than one format.",
  fileLowConfidence: "The identification is uncertain.",
} as const;

export const guardianHe = {
  guardianAngel: "המלאך השומר",
  guardianDescription: "בדיקת קישורים וקבצים במכשיר.",
  guardianNotice:
    "הבדיקות פועלות גם ללא חיבור לרשת. הקישורים והקבצים נשארים במכשיר. זיהוי סוג הקובץ אינו סריקה לאיתור נוזקות.",
  guardianLinks: "הגנה בקישורים",
  guardianLinksDetail:
    "בדיקת כתובות לאיתור שמות מתחם מתחזים, תווים נסתרים וטקסט מטעה.",
  guardianFiles: "הגנה בקבצים",
  guardianFilesDetail:
    "זיהוי קבצים מקומיים בעזרת Magika. התצוגה המקדימה תוסתר עד לזיהוי סוג הקובץ ללא אזהרות.",
  guardianMode: "מצב הזיהוי של Magika",
  guardianModeHelp:
    "סף נמוך יותר מאפשר להציע יותר סוגי קבצים. כשהזיהוי אינו ודאי, התצוגה המקדימה עדיין תוסתר.",
  guardianHigh: "ודאות גבוהה",
  guardianMedium: "ודאות בינונית",
  guardianBest: "ההערכה הסבירה ביותר",
  guardianLinkNote: "הבדיקה עלולה לפספס איומים.",
  guardianFileNote:
    "Magika מזהה סוגי קבצים. אין באפשרותה לקבוע אם הקובץ מכיל נוזקה.",
  linkMalformed: "הכתובת אינה תקינה או אינה מלאה.",
  linkLocal: "הכתובת עשויה להפנות למכשיר ברשת המקומית.",
  linkComplex: "הכתובת ארוכה במיוחד או כוללת תת־דומיינים רבים.",
  linkMixedScripts: "חלק משם המתחם משלב סוגי כתב שונים.",
  linkConfusable: "תווים בשם המתחם דומים לאותיות או לספרות אחרות.",
  linkImpersonation: "הכתובת כוללת שם של אתר אחר בתוך שם מתחם שונה.",
  linkSimilarDomain: "שם המתחם דומה מאוד לכתובת של אתר מוכר.",
  linkInvisible: "הקישור מכיל תווים נסתרים או תווים שמשנים את כיוון הכתיבה.",
  linkObfuscated: "קידוד או סימני הפרדה חריגים עלולים להסתיר את היעד.",
  linkUnencrypted: "חיבור HTTP אינו מוצפן.",
  linkLabelMismatch: "הטקסט המוצג מרמז על יעד אחר.",
  linkDangerousScheme:
    "הפרוטוקול עלול להפעיל קוד, לפתוח קבצים מקומיים או לבצע פעולות באפליקציה.",
  linkOtherScheme:
    "הקישור משתמש בפרוטוקול שאינו מיועד לגלישה. כדאי לבדוק איזו אפליקציה תפתח אותו.",
  linkCredentials: "טקסט לפני הסימן @ עלול להסתיר את השרת האמיתי.",
  linkPort: "היעד משתמש ביציאה לא שגרתית.",
  linkAddress: "היעד הוא כתובת IP ללא שם מתחם.",
  linkRedirect: "הכתובת מכילה קישור לאתר אחר ועשויה להפנות אליו.",
  fileUnidentified: "לא ניתן לזהות את סוג הקובץ.",
  fileUnavailable: "לא ניתן לבדוק את הקובץ המקומי.",
  fileUnverified: "אפשר לבדוק את תוכן הקובץ רק לאחר סיום ההורדה.",
  fileMimeMismatch: "התוכן אינו תואם לסוג הקובץ המוצהר.",
  fileExtensionMismatch: "סיומת הקובץ אינה תואמת לתוכן.",
  fileDangerousExtension: "סיומת זו עשויה לשמש להפעלת תוכנות או פקודות.",
  fileDoubleExtension: "סיומות מרובות עלולות להסוות את סוג הקובץ.",
  fileSuspiciousName: "רווחים או תווים חריגים עלולים להסוות את שם הקובץ.",
  fileInvisible: "שם הקובץ כולל תווים נסתרים או תווים שמשנים את כיוון הכתיבה.",
  fileExecutable: "הקובץ מכיל תוכנה שניתנת להפעלה.",
  fileScript: "נראה שהקובץ מכיל סקריפט.",
  fileActiveContent: "סוג קובץ זה עשוי להכיל תוכן פעיל.",
  fileAmbiguous: "התוכן מתאים ליותר מתבנית קובץ אחת.",
  fileLowConfidence: "זיהוי סוג הקובץ אינו ודאי.",
} as const satisfies Record<keyof typeof guardianEn, string>;
