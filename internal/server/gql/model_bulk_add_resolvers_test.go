package gql

import (
	"context"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/looplj/axonhub/internal/ent"
	"github.com/looplj/axonhub/internal/server/biz"
)

func TestChannelModelDiscoveryIDResolvers(t *testing.T) {
	t.Parallel()

	resolver := &Resolver{}
	failureResolver := &channelModelDiscoveryFailureResolver{resolver}

	failureID, err := failureResolver.ChannelID(context.Background(), &biz.ChannelModelDiscoveryFailure{ChannelID: 84})
	require.NoError(t, err)
	require.Equal(t, ent.TypeChannel, failureID.Type)
	require.Equal(t, 84, failureID.ID)
}
