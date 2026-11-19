import { gql } from '@apollo/client';
import { User } from '/imports/ui/Types/user';

export interface Caption {
  userId: string;
  user: Pick<User, 'avatar' | 'color' | 'isModerator' | 'name'>;
  captionText: string;
  captionId: string;
  captionType: string;
  createdAt: string;
}

export interface getCaptions {
  caption: Caption[];
}

export interface GetAudioCaptions {
  audio_caption: Array<{
    user: {
      avatar: string;
      color: string;
      isModerator: boolean;
      name: string;
    };
    transcript: string;
    transcriptId: string;
  }>;
}

// Subscription that filters by locale AND excludes current user's own captions
export const GET_CAPTIONS = gql`
  subscription getCaptions($locale: String!, $excludeUserId: String!) {
    caption(where: {
      locale: {_eq: $locale},
      userId: {_neq: $excludeUserId}
    }, order_by: [
      {createdAt: asc},
      {captionId: asc}
    ]) {
      userId
      user {
        avatar
        color
        isModerator
        name
      }
      captionText
      captionId
      captionType
      createdAt
    }
  }
`;

export default {
  GET_CAPTIONS,
};
