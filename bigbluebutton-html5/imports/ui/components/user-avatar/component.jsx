import React from 'react';
import PropTypes from 'prop-types';
import { getSettingsSingletonInstance } from '/imports/ui/services/settings';
import Styled from './styles';
import browserInfo from '/imports/utils/browserInfo';

const propTypes = {
  children: PropTypes.node,
  moderator: PropTypes.bool,
  presenter: PropTypes.bool,
  talking: PropTypes.bool,
  muted: PropTypes.bool,
  listenOnly: PropTypes.bool,
  voice: PropTypes.bool,
  noVoice: PropTypes.bool,
  color: PropTypes.string,
  emoji: PropTypes.bool,
  avatar: PropTypes.string,
  className: PropTypes.string,
  isSkeleton: PropTypes.bool,
  whiteboardAccess: PropTypes.bool,
  translationStatus: PropTypes.oneOf(['pending', 'ready', 'completed']),
};

const { isChrome, isFirefox, isEdge } = browserInfo;

const UserAvatar = ({
  children = <></>,
  moderator = false,
  presenter = false,
  className = '',
  talking = false,
  muted = false,
  listenOnly = false,
  color = '#000',
  voice = false,
  emoji = false,
  avatar = '',
  noVoice = false,
  whiteboardAccess = false,
  isSkeleton = false,
  translationStatus,
}) => {
  const Settings = getSettingsSingletonInstance();
  const { animations } = Settings.application;
  const translationStatusTitle = {
    pending: 'Translation in progress',
    ready: 'Translation ready',
    completed: 'Translation just completed',
  }[translationStatus];

  return (
    <>
      {isSkeleton && (<Styled.Skeleton>{children}</Styled.Skeleton>)}

      {!isSkeleton && (
        <Styled.Avatar
          aria-hidden="true"
          data-test={moderator ? 'moderatorAvatar' : 'viewerAvatar'}
          moderator={moderator}
          presenter={presenter}
          className={className}
          whiteboardAccess={whiteboardAccess && !presenter}
          muted={muted}
          listenOnly={listenOnly}
          voice={voice}
          noVoice={noVoice && !listenOnly}
          isChrome={isChrome}
          isFirefox={isFirefox}
          isEdge={isEdge}
          style={{
            backgroundColor: color,
            color, // We need the same color on both for the border
          }}
        >

          <Styled.Talking talking={talking && !muted} animations={animations} />

          {avatar.length !== 0 && !emoji
            ? (
              <Styled.Image>
                <Styled.Img
                  moderator={moderator}
                  src={avatar}
                />
              </Styled.Image>
            ) : (
              <Styled.Content>
                {children}
              </Styled.Content>
            )}
          {translationStatus && (
            <Styled.TranslationStatusDot
              $status={translationStatus}
              data-state={translationStatus}
              aria-hidden="true"
              title={translationStatusTitle}
            />
          )}
        </Styled.Avatar>
      )}
    </>
  );
};

UserAvatar.propTypes = propTypes;

export default UserAvatar;
