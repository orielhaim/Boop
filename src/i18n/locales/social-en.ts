import { socialPostEn } from "./social-post-en";

export const socialEn = {
  title: "Social",
  following: "Following",
  discover: "Discover",
  bookmarks: "Bookmarks",
  search: "Search",
  notifications: "Notifications",
  library: "Feeds and lists",
  profile: "Profile",
  myProfile: "Your public profile",
  thread: "Thread",
  offline: "You're offline. Showing saved posts.",
  partial: "Some posts may be missing while relays catch up.",
  unavailable: "Your feed is unavailable right now.",
  sensitive: "Sensitive post",
  newPosts_one: "{{count}}{{more}} new post",
  newPosts_other: "{{count}}{{more}} new posts",
  newReplies_one: "{{count}}{{more}} new reply",
  newReplies_other: "{{count}}{{more}} new replies",
  reviewUpdates: "Review feed updates",
  missingAncestry: "Some earlier posts in this conversation are unavailable.",
  previous: "Load earlier posts",
  previousFeedPage: "Load newer saved posts",
  loadMore: "Load more",
  retry: "Try again",
  commandUnavailable: "Couldn't update the feed. Try again.",
  viewConversation: "View full conversation",
  openLink: "Open external link",
  cancel: "Cancel",
  emptyStates: {
    following: {
      title: "Your feed starts here",
      detail: "Posts from people you follow will appear here.",
    },
    discover: {
      title: "Nothing to discover yet",
      detail: "Explore public feeds, lists, or search for people and topics.",
    },
    bookmarks: {
      title: "No bookmarks yet",
      detail: "Posts saved to your public bookmark list will appear here.",
    },
    privateBookmarks: {
      title: "No private bookmarks yet",
      detail: "Your private bookmarks will appear here when available.",
    },
    search: {
      title: "Find something to read",
      detail: "Search posts, people, hashtags, or Nostr addresses.",
    },
    noResults: {
      title: "No matches found",
      detail:
        "Try a different search. Results depend on the data available to Boop.",
    },
    notifications: {
      title: "You're all caught up",
      detail: "New mentions, replies, reactions, and follows will appear here.",
    },
    profile: {
      title: "No posts to show",
      detail: "Public posts from this profile will appear here when available.",
    },
    thread: {
      title: "This post is unavailable",
      detail:
        "The post may have been removed or may be missing from the relays Boop can reach.",
    },
    replies: {
      title: "No replies to show",
      detail: "Replies from available relays will appear below this post.",
    },
    library: {
      title: "No feeds or lists found",
      detail:
        "Public lists and readable relays will appear here when available.",
    },
    list: {
      title: "No posts in this list",
      detail: "Posts from people on this list will appear here when available.",
    },
    hashtag: {
      title: "No posts for this hashtag",
      detail: "Try searching for a related topic.",
    },
    relay: {
      title: "No posts from this relay",
      detail: "Pull to refresh or try another relay from Feeds and lists.",
    },
    unavailable: {
      title: "Couldn't load this page",
      detail: "Try again when a connection is available.",
    },
  },
  ...socialPostEn,
};
