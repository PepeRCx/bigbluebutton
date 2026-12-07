import React, { useEffect, useRef } from 'react';
import { layoutSelect } from '/imports/ui/components/layout/context';
import { Layout } from '/imports/ui/components/layout/layoutTypes';
import useCurrentUser from '/imports/ui/core/hooks/useCurrentUser';
import ButtonEmoji from '/imports/ui/components/common/button/button-emoji/ButtonEmoji';
import BBBMenu from '/imports/ui/components/common/menu/component';
import { defineMessages, useIntl } from 'react-intl';
import { useMutation } from '@apollo/client';
import Styled from './styles';
import {
  setAudioCaptions, setUserLocaleProperty,
} from '../service';
import { MenuSeparatorItemType, MenuOptionItemType } from '/imports/ui/components/common/menu/menuTypes';
import useAudioCaptionEnable from '/imports/ui/core/local-states/useAudioCaptionEnable';
import { User } from '/imports/ui/Types/user';
import { SET_CAPTION_LOCALE } from '/imports/ui/core/graphql/mutations/userMutations';
import useMeeting from '/imports/ui/core/hooks/useMeeting';
import { ActiveCaptionsResponse, getactiveCaptions } from './queries';
import useDeduplicatedSubscription from '/imports/ui/core/hooks/useDeduplicatedSubscription';

const getTranslationLanguages = () => window.meetingClientSettings?.public?.app?.audioCaptions
  ?.translation?.supportedLanguages || [];

const getAllowedCaptionLocales = () => window.meetingClientSettings?.public?.app?.audioCaptions
  ?.language?.available || [];

const messages: { [key: string]: { id: string; description?: string } } = {
  start: {
    id: 'app.audio.captions.button.start',
    description: 'Start audio captions',
  },
  stop: {
    id: 'app.audio.captions.button.stop',
    description: 'Stop audio captions',
  },
  transcriptionSettings: {
    id: 'app.audio.captions.button.transcriptionSettings',
    description: 'Audio captions settings modal',
  },

  showCaptionsIn: {
    id: 'app.audio.captions.button.showCaptionsIn',
    description: 'Show captions in language selector label',
  },
};

const intlMessages = defineMessages(messages);

interface AudioCaptionsButtonProps {
  isRTL: boolean;
  availableVoices: string[];
  currentCaptionLocale: string;
  isSupported: boolean;
}

const DISABLED = '';

const AudioCaptionsButton: React.FC<AudioCaptionsButtonProps> = ({
  isRTL,
  currentCaptionLocale,
  availableVoices,
  isSupported,
}) => {
  const PROVIDER = window.meetingClientSettings.public.app.audioCaptions.provider;
  const allowedCaptionLocales = getAllowedCaptionLocales();
  const filteredAvailableVoices = Array.from(new Set(
    availableVoices.filter((voice) => voice !== 'auto' && voice !== '' && allowedCaptionLocales.includes(voice)),
  ));

  const intl = useIntl();
  const [active] = useAudioCaptionEnable();
  const [setCaptionLocaleMutation] = useMutation(SET_CAPTION_LOCALE);

  const setUserCaptionLocale = (captionLocale: string, provider: string) => {
    setCaptionLocaleMutation({
      variables: {
        locale: captionLocale,
        provider,
      },
    });
  };

  const isCaptionLocaleSet = () => currentCaptionLocale === DISABLED;
  const fallbackLocale = filteredAvailableVoices.includes(navigator.language)
    ? navigator.language
    : filteredAvailableVoices[0] || allowedCaptionLocales[0] || 'en-US';
  const isCurrentCaptionLocaleAllowed = allowedCaptionLocales.includes(currentCaptionLocale);

  const getSelectedLocaleValue = (isCaptionLocaleSet() || !isCurrentCaptionLocaleAllowed)
    ? fallbackLocale
    : currentCaptionLocale;

  const selectedCaptionLocale = useRef(getSelectedLocaleValue);

  useEffect(() => {
    if (!isCaptionLocaleSet()) selectedCaptionLocale.current = getSelectedLocaleValue;
  }, [currentCaptionLocale]);

  const shouldRenderSelector = isSupported && filteredAvailableVoices.length > 0;

  // Build "Show captions in" language options
  const getCaptionLanguageOptions = (): (MenuOptionItemType | MenuSeparatorItemType)[] => {
    const languagesByLocale = new Map(
      getTranslationLanguages()
        .filter((lang) => allowedCaptionLocales.includes(lang.locale))
        .map((lang) => [lang.locale, lang]),
    );

    return Array.from(languagesByLocale.values())
      .map((lang) => ({
        icon: '',
        label: lang.name,
        key: `caption-${lang.locale}`,
        iconRight: selectedCaptionLocale.current === lang.locale ? 'check' : null,
        customStyles: (selectedCaptionLocale.current === lang.locale) && Styled.SelectedLabel,
        onClick: () => {
          selectedCaptionLocale.current = lang.locale;
          setUserLocaleProperty(lang.locale, setUserCaptionLocale);
        },
      }));
  };

  const getAvailableLocalesList = () => {
    const menuItems: (MenuOptionItemType | MenuSeparatorItemType | undefined)[] = [
      // "Show captions in" section header
      {
        key: 'showCaptionsInHeader',
        label: intl.formatMessage(intlMessages.showCaptionsIn),
        customStyles: Styled.TitleLabel,
        disabled: true,
      },
      {
        key: 'separator-caption-start',
        isSeparator: true,
      },
      ...getCaptionLanguageOptions(),
    ];

    return menuItems.filter((e) => e);
  };

  const onToggleClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!currentCaptionLocale && !active) {
      setUserCaptionLocale(filteredAvailableVoices[0] || fallbackLocale, PROVIDER);
    }
    setAudioCaptions(!active);
  };

  const startStopCaptionsButton = (
    <Styled.ClosedCaptionToggleButton
      active={active}
      icon={active ? 'closed_caption' : 'closed_caption_stop'}
      label={intl.formatMessage(active ? intlMessages.stop : intlMessages.start)}
      color={active ? 'primary' : 'default'}
      hideLabel
      circle
      size="lg"
      onClick={onToggleClick}
    />
  );

  return (
    shouldRenderSelector
      ? (
        <Styled.SpanButtonWrapper active={active}>
          <BBBMenu
            trigger={(
              <>
                { startStopCaptionsButton }
                <ButtonEmoji
                  emoji="device_list_selector"
                  hideLabel
                  label={intl.formatMessage(intlMessages.transcriptionSettings)}
                  tabIndex={0}
                  rotate
                />
              </>
            )}
            actions={getAvailableLocalesList()}
            opts={{
              id: 'default-dropdown-menu',
              keepMounted: true,
              transitionDuration: 0,
              elevation: 3,
              getcontentanchorel: null,
              fullwidth: 'true',
              anchorOrigin: { vertical: 'top', horizontal: isRTL ? 'right' : 'left' },
              transformOrigin: { vertical: 'bottom', horizontal: isRTL ? 'right' : 'left' },
            }}
          />
        </Styled.SpanButtonWrapper>
      ) : startStopCaptionsButton
  );
};

const AudioCaptionsButtonContainer: React.FC = () => {
  const isRTL = layoutSelect((i: Layout) => i.isRTL);
  const {
    data: currentUser,
    loading: currentUserLoading,
  } = useCurrentUser(
    (user: Partial<User>) => ({
      captionLocale: user.captionLocale,
      voice: user.voice,
      speechLocale: user.speechLocale,
    }),
  );

  const {
    data: currentMeetingData,
    loading: currentMeetingLoading,
  } = useMeeting((m) => ({
    componentsFlags: m.componentsFlags,
  }));

  const {
    data: activeCaptionsData,
    loading: activeCaptionsLoading,
  } = useDeduplicatedSubscription<ActiveCaptionsResponse>(getactiveCaptions);

  if (currentUserLoading) return null;
  if (currentMeetingLoading) return null;
  if (activeCaptionsLoading) return null;
  if (!currentUser) return null;
  if (!currentMeetingData) return null;
  if (!activeCaptionsData) return null;

  const availableVoices = activeCaptionsData.caption_activeLocales.map((caption) => caption.locale);
  const currentCaptionLocale = currentUser.captionLocale || '';
  const isSupported = availableVoices.length > 0;

  if (!currentMeetingData?.componentsFlags?.hasCaption) return null;

  return (
    <AudioCaptionsButton
      isRTL={isRTL}
      availableVoices={availableVoices}
      currentCaptionLocale={currentCaptionLocale}
      isSupported={isSupported}
    />
  );
};

export default AudioCaptionsButtonContainer;
